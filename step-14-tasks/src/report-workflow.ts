import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowSleepDuration, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import type { Client } from "pg";
import { addUp, askToConfirm, closeReport, findReport, goOn, markStep, monthRange, monthTotals, saveTotals, type MonthTotals } from "./reports";
import { databaseFor } from "./router";
import { summarize } from "./sales";
import { databaseOf, inTenant, resolveTenant, type TenantEnvelope } from "./tenant";

// The pizza order. Each step.do is saved when it finishes: after a crash the Workflow reads the
// saved result instead of running the step again. A step that did not finish runs again from the
// start, so every step here gives the same result if it runs twice.

export type ReportParams = TenantEnvelope & { year: number; toYear?: number };

export const APPROVAL_EVENT = "report-approval"; // letters, digits, - and _ only
export type Approval = { approverId: string };

export const CONFIRM_EVENT = "report-confirmation";
export type Confirmation = { confirmed: boolean };

const RETRY: WorkflowStepConfig = { retries: { limit: 3, delay: "10 seconds", backoff: "exponential" }, timeout: "2 minutes" };

export class SalesReport extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: WorkflowEvent<ReportParams>, step: WorkflowStep): Promise<{ status: string }> {
    const { orgId, userId, year, toYear = year } = event.payload;
    const monthCount = (toYear - year + 1) * 12;
    const reportId = event.instanceId;

    // One transaction for this company, in this company's own database.
    const db = async <T>(work: (client: Client) => Promise<T>): Promise<T> => {
      const HYPERDRIVE = databaseFor(this.env, await databaseOf(this.env.AUTH_DB, orgId));
      return inTenant({ HYPERDRIVE }, orgId, work);
    };

    try {
      // More than a year of orders: say how big it is, then sleep until the person answers.
      if (toYear > year) {
        const stopped = await this.confirm(step, event.payload, reportId, db);
        if (stopped) return { status: stopped };
      }

      const months: MonthTotals[] = [];
      for (let i = 1; i <= monthCount; i++) {
        const reportYear = year + Math.floor((i - 1) / 12);
        const month = ((i - 1) % 12) + 1;
        // The name is what a saved result is found by, so it must be the same on every run.
        const name = `month-${String(i).padStart(2, "0")}`;
        months.push(
          // Reading changes nothing, so reading twice is harmless.
          await step.do(name, RETRY, () =>
            db(async (client) => {
              await markStep(client, orgId, reportId, `adding up month ${i} of ${monthCount}`);
              return monthTotals(client, orgId, reportYear, month);
            }),
          ),
        );
      }

      // Updates the one row for this run, and only while it is still 'building'.
      await step.do("save-report", RETRY, () => db((client) => saveTotals(client, orgId, reportId, addUp(months))));

      // The instance sleeps here and uses no CPU. A timeout is thrown as an error.
      let approval: Approval;
      try {
        const answer = await step.waitForEvent<Approval>("wait-for-approval", {
          type: APPROVAL_EVENT,
          timeout: this.env.APPROVAL_TIMEOUT as WorkflowSleepDuration,
        });
        approval = answer.payload;
      } catch {
        await step.do("expire", RETRY, () =>
          db((client) => closeReport(client, orgId, reportId, "expired", "Nobody approved it in time, so it was not published. Start a new report.")),
        );
        return { status: "expired" };
      }

      // Days may have passed. Both people are looked up again, in the same step that publishes.
      const status = await step.do("publish", RETRY, async () => {
        const approver = await resolveTenant(this.env.AUTH_DB, approval.approverId, orgId);
        const starter = await resolveTenant(this.env.AUTH_DB, userId, orgId);
        const refusal =
          approver?.role !== "admin"
            ? "Not published: the person who approved it is no longer a company admin."
            : !starter
              ? "Not published: the person who started it is no longer a member of the company."
              : null;
        return db(async (client) => {
          await closeReport(client, orgId, reportId, refusal ? "refused" : "published", refusal, refusal ? null : approval.approverId);
          return (await findReport(client, orgId, reportId))?.status ?? "unknown";
        });
      });
      return { status };
    } catch (error) {
      // A step used up its retries. Say so in the row, so the report doesn't look "building" forever.
      await step.do("mark-failed", RETRY, () =>
        db((client) => closeReport(client, orgId, reportId, "failed", "The report could not be built (a temporary problem). Start a new one.")),
      );
      throw error;
    }
  }

  // Returns the status the report ended in, or null to carry on building.
  private async confirm(
    step: WorkflowStep,
    { orgId, userId, year, toYear = year }: ReportParams,
    reportId: string,
    db: <T>(work: (client: Client) => Promise<T>) => Promise<T>,
  ): Promise<string | null> {
    await step.do("ask-to-confirm", RETRY, () =>
      db(async (client) => {
        const range = { from: monthRange(year, 1).from, to: monthRange(toYear, 12).to };
        const { totals } = await summarize(client, orgId, "product", range, 1);
        const months = (toYear - year + 1) * 12;
        await askToConfirm(client, orgId, reportId, `${totals.orders} orders across ${months} months (${year} to ${toYear})`);
      }),
    );

    let answer: Confirmation | null = null;
    try {
      const received = await step.waitForEvent<Confirmation>("wait-for-confirmation", {
        type: CONFIRM_EVENT,
        timeout: this.env.APPROVAL_TIMEOUT as WorkflowSleepDuration,
      });
      answer = received.payload;
    } catch {
      // Nobody answered in time.
    }

    // The wait may have taken days, so membership is looked up again before anything goes on.
    return step.do("after-confirmation", RETRY, async () => {
      const starter = await resolveTenant(this.env.AUTH_DB, userId, orgId);
      return db(async (client) => {
        if (!starter) await closeReport(client, orgId, reportId, "cancelled", "Cancelled: the person who started it is no longer a member of the company.");
        else if (!answer) await closeReport(client, orgId, reportId, "expired", "Nobody confirmed it in time. Start a new report.");
        else if (!answer.confirmed) await closeReport(client, orgId, reportId, "cancelled", "Cancelled: you chose not to go on.");
        else await goOn(client, orgId, reportId);
        const status = (await findReport(client, orgId, reportId))?.status ?? "unknown";
        return status === "building" ? null : status;
      });
    });
  }
}

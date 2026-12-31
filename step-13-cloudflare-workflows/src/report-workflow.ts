import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowSleepDuration, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import type { Client } from "pg";
import { addUp, closeReport, findReport, markStep, monthTotals, saveTotals, type MonthTotals } from "./reports";
import { databaseFor } from "./router";
import { databaseOf, inTenant, resolveTenant, type TenantEnvelope } from "./tenant";

// The pizza order. Each step.do is saved when it finishes: after a crash the Workflow reads the
// saved result instead of running the step again. A step that did not finish runs again from the
// start, so every step here gives the same result if it runs twice.

export type ReportParams = TenantEnvelope & { year: number };

export const APPROVAL_EVENT = "report-approval"; // letters, digits, - and _ only
export type Approval = { approverId: string };

const RETRY: WorkflowStepConfig = { retries: { limit: 3, delay: "10 seconds", backoff: "exponential" }, timeout: "2 minutes" };

export class SalesReport extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: WorkflowEvent<ReportParams>, step: WorkflowStep): Promise<{ status: string }> {
    const { orgId, userId, year } = event.payload;
    const reportId = event.instanceId;

    // One transaction for this company, in this company's own database.
    const db = async <T>(work: (client: Client) => Promise<T>): Promise<T> => {
      const HYPERDRIVE = databaseFor(this.env, await databaseOf(this.env.AUTH_DB, orgId));
      return inTenant({ HYPERDRIVE }, orgId, work);
    };

    try {
      const months: MonthTotals[] = [];
      for (let month = 1; month <= 12; month++) {
        // The name is what a saved result is found by, so it must be the same on every run.
        const name = `month-${String(month).padStart(2, "0")}`;
        months.push(
          // Reading changes nothing, so reading twice is harmless.
          await step.do(name, RETRY, () =>
            db(async (client) => {
              await markStep(client, orgId, reportId, `adding up month ${month} of 12`);
              return monthTotals(client, orgId, year, month);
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
}

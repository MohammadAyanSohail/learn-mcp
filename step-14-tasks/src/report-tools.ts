import { env } from "cloudflare:workers";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { APPROVAL_EVENT, type Approval, type ReportParams } from "./report-workflow";
import { closeReport, createReport, findReport, type ReportTotals } from "./reports";
import { fail, guard, ok } from "./results";
import { envelopeOf, forTenant, tenantOf } from "./tenant";
import { rateLimited } from "./user-state-client";

// The counter: take the order, hand back a ticket (the report ID), answer "is it ready?" and ring
// the bell the Workflow is waiting for. The work itself is in src/report-workflow.ts.

const reportWorkflow = () => env.SALES_REPORT as unknown as Workflow<ReportParams>;

// One answer for "another company's", "not yours" and "doesn't exist", so IDs can't be probed.
const NOT_FOUND = "You have no report with that ID. Use the reportId that start_sales_report returned.";

const reportId = z.uuid().describe("The reportId that start_sales_report returned.");

const ranked = z.array(z.object({ name: z.string(), revenue: z.number() }));

const statusSchema = z.object({
  reportId: z.string(),
  year: z.number().int(),
  status: z.enum(["building", "awaiting_approval", "published", "expired", "refused", "failed"]),
  currentStep: z.string(),
  finished: z.boolean(),
  reason: z.string().nullable(),
  summary: z
    .object({
      orders: z.number().int(),
      revenue: z.number(),
      bestMonth: z.string().nullable(),
      topProducts: ranked,
      topCustomers: ranked,
    })
    .nullable()
    .describe("Null until the report is published. A company admin also sees it while it waits for approval."),
});

function summaryOf(totals: ReportTotals) {
  const best = [...totals.months].sort((a, b) => b.revenue - a.revenue)[0];
  return {
    orders: totals.orders,
    revenue: totals.revenue,
    bestMonth: best && best.revenue > 0 ? best.month : null,
    topProducts: totals.products.slice(0, 3),
    topCustomers: totals.customers.slice(0, 3),
  };
}

export function registerReportTools(server: McpServer): void {
  server.registerTool(
    "start_sales_report",
    {
      title: "Start a year-end sales report",
      description:
        "Start building your company's sales report for one calendar year, in the background. It returns a reportId at once; " +
        "call get_report_status with it to follow progress. When built, the report waits for a company admin to approve it " +
        "with approve_report before it is published, and it is discarded as 'expired' if nobody does in time. " +
        "For a quick total or chart, use get_sales_summary instead. Each call starts a new report, so do not call it again just to check progress.",
      inputSchema: z.object({ year: z.number().int().min(2000).max(2100).describe("The calendar year, for example 2026.") }),
      outputSchema: z.object({ reportId: z.string(), year: z.number().int() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    guard(
      rateLimited(async ({ year }, ctx: ServerContext) => {
        const tenant = tenantOf(ctx);
        const id = crypto.randomUUID();
        // The row first: the Workflow only updates it, and the status tool can answer at once.
        await forTenant(ctx, (client, orgId) => createReport(client, orgId, tenant.userId, id, year));
        try {
          await reportWorkflow().create({ id, params: { ...envelopeOf(tenant), year } });
        } catch (error) {
          await forTenant(ctx, (client, orgId) => closeReport(client, orgId, id, "failed", "The report could not be started. Start a new one."));
          throw error;
        }
        return ok(`Report ${id} for ${year} has started. Check it with get_report_status.`, { reportId: id, year });
      }),
    ),
  );

  server.registerTool(
    "get_report_status",
    {
      title: "Check a sales report",
      description:
        "Show how far a year-end sales report has got and, once published, its summary. You can see the reports you started; " +
        "a company admin can see all of the company's reports. If status is 'building', wait a few seconds before asking again. " +
        "If it is 'awaiting_approval', stop checking and tell the user an admin must approve it. It changes nothing.",
      inputSchema: z.object({ reportId }),
      outputSchema: statusSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    guard(async ({ reportId }, ctx) => {
      const { userId, role } = tenantOf(ctx);
      const found = await forTenant(ctx, (client, orgId) => findReport(client, orgId, reportId));
      if (!found || (found.user_id !== userId && role !== "admin")) return fail(NOT_FOUND);
      const mayRead = found.status === "published" || (found.status === "awaiting_approval" && role === "admin");
      const summary = mayRead && found.totals ? summaryOf(found.totals) : null;
      const finished = !["building", "awaiting_approval"].includes(found.status);
      const list = (rows: { name: string; revenue: number }[]) => rows.map((r) => `${r.name} (Rs ${r.revenue})`).join(", ") || "none";
      const text =
        `Report ${reportId} for ${found.year}: ${found.status}, step: ${found.current_step}.` +
        (found.reason ? `\n${found.reason}` : "") +
        (summary
          ? `\n${summary.orders} orders, Rs ${summary.revenue} in total. Best month: ${summary.bestMonth ?? "none"}.` +
            `\nTop products: ${list(summary.topProducts)}\nTop customers: ${list(summary.topCustomers)}`
          : "");
      return ok(text, { reportId, year: found.year, status: found.status, currentStep: found.current_step, finished, reason: found.reason, summary });
    }),
  );

  server.registerTool(
    "approve_report",
    {
      title: "Approve and publish a sales report (admins only)",
      description:
        "Approve a year-end report that is 'awaiting_approval', which publishes it. Show the user the summary from get_report_status " +
        "and get their clear yes before calling. Only company admins may use this; for a member it returns a 403 error, so do not retry.",
      inputSchema: z.object({ reportId }),
      outputSchema: z.object({ reportId: z.string(), approvalSent: z.boolean() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    guard(
      rateLimited(async ({ reportId }, ctx: ServerContext) => {
        const { userId, role } = tenantOf(ctx);
        if (role !== "admin") {
          return fail("403 Forbidden: only company admins can approve reports, and your role is member. Nothing was changed. Ask a company admin.");
        }
        // Looked up inside this company only, so another company's ID is simply not found.
        const found = await forTenant(ctx, (client, orgId) => findReport(client, orgId, reportId));
        if (!found) return fail(NOT_FOUND);
        if (found.status === "building") return fail("This report is still being built. Check get_report_status, and approve once it is awaiting_approval.");
        if (found.status !== "awaiting_approval") return fail(`This report is already ${found.status}. Nothing was changed.`);
        const instance = await reportWorkflow().get(reportId);
        const payload: Approval = { approverId: userId };
        await instance.sendEvent({ type: APPROVAL_EVENT, payload });
        return ok(`Approval sent for report ${reportId}. Call get_report_status in a few seconds to see that it was published.`, { reportId, approvalSent: true });
      }),
    ),
  );
}

import { env } from "cloudflare:workers";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { declaresTasksExtension } from "@modelcontextprotocol/server/ext/tasks";
import { NOT_FOUND, reportView, statusSchema, visibleTo } from "./report-view";
import { reportTasks } from "./report-tasks";
import { APPROVAL_EVENT, type Approval, type ReportParams } from "./report-workflow";
import { closeReport, createReport, findReport, MAX_YEARS } from "./reports";
import { fail, guard, ok } from "./results";
import { WIDGETS } from "./widgets";
import { envelopeOf, forTenant, tenantOf } from "./tenant";
import { rateLimited } from "./user-state-client";

// The counter: take the order, hand back a ticket (the report ID), answer "is it ready?" and ring
// the bell the Workflow is waiting for. The work itself is in src/report-workflow.ts.

const reportWorkflow = () => env.SALES_REPORT as unknown as Workflow<ReportParams>;

// Whether this app can show the user a form.
const declaresElicitation = (ctx: ServerContext) => {
  const capabilities = (ctx.mcpReq.envelope as Record<string, { elicitation?: unknown } | undefined> | undefined)?.["io.modelcontextprotocol/clientCapabilities"];
  return capabilities?.elicitation !== undefined;
};

const reportId = z.uuid().describe("The reportId that start_sales_report returned.");

// The row first: the Workflow only updates it, and whoever asks can be answered at once.
async function startReport(ctx: ServerContext, year: number, toYear = year): Promise<string> {
  const tenant = tenantOf(ctx);
  const id = crypto.randomUUID();
  await forTenant(ctx, (client, orgId) => createReport(client, orgId, tenant.userId, id, year, toYear));
  try {
    await reportWorkflow().create({ id, params: { ...envelopeOf(tenant), year, toYear } });
  } catch (error) {
    await forTenant(ctx, (client, orgId) => closeReport(client, orgId, id, "failed", "The report could not be started. Start a new one."));
    throw error;
  }
  return id;
}

export function registerReportTools(server: McpServer): void {
  registerAppTool(
    server,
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
      _meta: { ui: { resourceUri: WIDGETS.report.uri } },
    },
    guard(
      rateLimited(async ({ year }, ctx: ServerContext) => {
        const id = await startReport(ctx, year);
        return ok(`Report ${id} for ${year} has started. Check it with get_report_status.`, { reportId: id, year });
      }),
    ),
  );

  // The same job behind the standard MCP face: the answer is a task handle, followed with tasks/get.
  registerAppTool(
    server,
    "generate_sales_report",
    {
      title: "Generate a year-end sales report (task)",
      description:
        `Build your company's sales report for one or more calendar years (up to ${MAX_YEARS}) as a long-running task, for apps that support MCP Tasks. ` +
        "More than one year asks the user to confirm first. The task finishes once a company admin approves the report with approve_report. " +
        "If your app does not support tasks, use start_sales_report instead. Each call starts a new report.",
      inputSchema: z.object({
        fromYear: z.number().int().min(2000).max(2100).describe("The first calendar year, for example 2026."),
        toYear: z.number().int().min(2000).max(2100).optional().describe("The last calendar year. Leave out for a one-year report."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.report.uri } },
    },
    guard(
      rateLimited(async ({ fromYear, toYear = fromYear }, ctx: ServerContext) => {
        // What the app says it can do. Names only, no data: it shows why a task was or wasn't offered.
        const envelope = ctx.mcpReq.envelope as Record<string, { extensions?: object } | string | undefined> | undefined;
        const capabilities = envelope?.["io.modelcontextprotocol/clientCapabilities"];
        console.log("task request", {
          protocol: envelope?.["io.modelcontextprotocol/protocolVersion"] ?? "older than 2026-07-28",
          supports: typeof capabilities === "object" ? Object.keys(capabilities) : [],
          extensions: typeof capabilities === "object" ? Object.keys(capabilities.extensions ?? {}) : [],
        });
        // Asked first: an app that can't follow a task must not leave a report running that it never hears of.
        if (!declaresTasksExtension(ctx)) {
          return fail("This app does not support MCP Tasks. Nothing was started. Use start_sales_report, then get_report_status.");
        }
        if (toYear < fromYear || toYear - fromYear >= MAX_YEARS) {
          return fail(`toYear must be from fromYear up to ${MAX_YEARS - 1} years later. Nothing was started.`);
        }
        if (toYear > fromYear && !declaresElicitation(ctx)) {
          return fail("This app can't ask you to confirm a report of more than one year. Nothing was started. Ask for one year at a time.");
        }
        const id = await startReport(ctx, fromYear, toYear);
        return reportTasks.create(ctx, { context: { reportId: id } });
      }),
    ),
  );

  // No card here: the card from the start tool calls this itself, so a card per check would only repeat it.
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
      if (!found || !visibleTo(found, userId, role)) return fail(NOT_FOUND);
      const view = reportView(reportId, found, role);
      return ok(view.text, view.data);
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
        if (found.status === "awaiting_confirmation") return fail("The person who asked for this report has not confirmed it yet. Nothing was changed.");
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

import { env } from "cloudflare:workers";
import { ProtocolError, ProtocolErrorCode, type InputResponses } from "@modelcontextprotocol/server";
import { TasksExtension, type CreateTaskParams, type DetailedTask, type Task, type TaskAccess, type TaskStore } from "@modelcontextprotocol/server/ext/tasks";
import { z } from "zod";
import { reportView, visibleTo, type ReportRow } from "./report-view";
import { CONFIRM_EVENT, type Confirmation, type ReportParams } from "./report-workflow";
import { closeReport, findReport } from "./reports";
import { databaseFor } from "./router";
import { inTenant, resolveTenant, tenantOf } from "./tenant";

// The tailor's counter for MCP Tasks. The slip number (task ID) is the report ID, which is also the
// Workflow's instance ID. Nothing is kept in memory: every tasks/get reads the report's row, so any
// copy of the Worker can answer.

const POLL_MS = 5_000;
const CONFIRM_KEY = "confirm-size";

// What the app sends back for the form. Anything but an accepted "yes" means stop.
const answerSchema = z.object({ action: z.enum(["accept", "decline", "cancel"]), content: z.object({ confirm: z.boolean() }).partial().optional() });

const workflow = () => env.SALES_REPORT as unknown as Workflow<ReportParams>;

// Who is asking, as the extension hands it to the store on every tasks/* request.
type Caller = { orgId: string; userId: string };

const isUuid = (value: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

// The report this caller may see, or undefined. The membership and role are looked up again now,
// not remembered from when the task was created.
async function lookUp(taskId: string, access?: TaskAccess) {
  if (!access?.principal || !isUuid(taskId)) return undefined;
  const { orgId, userId } = JSON.parse(access.principal) as Caller;
  const tenant = await resolveTenant(env.AUTH_DB, userId, orgId);
  if (!tenant) return undefined;
  const db = { HYPERDRIVE: databaseFor(env, tenant) };
  const row = await inTenant(db, orgId, (client) => findReport(client, orgId, taskId));
  if (!row || !visibleTo(row, userId, tenant.role)) return undefined;
  return { row, role: tenant.role, db, orgId, starter: row.user_id === userId };
}

function toTask(taskId: string, row: ReportRow, role: "admin" | "member", starter: boolean): DetailedTask {
  const base = {
    taskId,
    createdAt: row.created_at.toISOString(),
    lastUpdatedAt: (row.decided_at ?? row.created_at).toISOString(),
    ttlMs: null, // the report's row is kept, so the handle never expires
    pollIntervalMs: POLL_MS,
  };
  switch (row.status) {
    case "awaiting_confirmation":
      // Only the person who asked may answer, so only they are asked. An admin just sees it waiting.
      if (!starter) return { ...base, status: "working", statusMessage: "waiting for the person who asked to confirm it" };
      return {
        ...base,
        status: "input_required",
        statusMessage: row.current_step,
        inputRequests: {
          [CONFIRM_KEY]: {
            method: "elicitation/create",
            params: {
              mode: "form",
              message: `This is a big report: ${row.current_step}. Build it?`,
              requestedSchema: { type: "object", properties: { confirm: { type: "boolean", title: "Build the report" } }, required: ["confirm"] },
            },
          },
        },
      };
    case "cancelled":
      return { ...base, status: "cancelled", statusMessage: row.reason ?? "Cancelled." };
    case "building":
      return { ...base, status: "working", statusMessage: row.current_step };
    case "awaiting_approval":
      // Not input_required: the answer must come from a company admin, who may not hold this handle.
      return { ...base, status: "working", statusMessage: "waiting for a company admin to approve it (approve_report)" };
    case "failed": {
      const message = row.reason ?? "The report could not be built.";
      return { ...base, status: "failed", statusMessage: message, error: { code: -32603, message } };
    }
    default: {
      // published, expired and refused all ran to the end. The last two produced no report.
      const view = reportView(taskId, row, role);
      return {
        ...base,
        status: "completed",
        statusMessage: row.status,
        result: {
          content: [{ type: "text", text: view.text }],
          structuredContent: view.data,
          ...(row.status === "published" ? {} : { isError: true }),
        },
      };
    }
  }
}

const store: TaskStore = {
  // generate_sales_report has already saved the row and started the Workflow, so this only hands
  // out the slip.
  async create({ context, pollIntervalMs }: CreateTaskParams): Promise<Task> {
    const now = new Date().toISOString();
    return { taskId: String(context?.reportId), status: "working", createdAt: now, lastUpdatedAt: now, ttlMs: null, pollIntervalMs };
  },
  async get(taskId, access) {
    const found = await lookUp(taskId, access);
    return found && toTask(taskId, found.row, found.role, found.starter);
  },
  async update(taskId: string, answers: InputResponses, access?: TaskAccess) {
    const found = await lookUp(taskId, access);
    if (!found) return false;
    const given = answers[CONFIRM_KEY];
    // Unknown keys and answers nobody is waiting for are ignored, as the extension asks.
    if (given === undefined || found.row.status !== "awaiting_confirmation") return true;
    if (!found.starter) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Only the person who asked for this report may confirm it.");
    const answer = answerSchema.safeParse(given);
    if (!answer.success) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "The answer does not fit the question that was asked.");
    const payload: Confirmation = { confirmed: answer.data.action === "accept" && answer.data.content?.confirm === true };
    await (await workflow().get(taskId)).sendEvent({ type: CONFIRM_EVENT, payload });
    return true;
  },
  async cancel(taskId, access) {
    const found = await lookUp(taskId, access);
    if (!found) return false;
    // The row first: once it says cancelled, no later step can publish, even if stopping the run fails.
    await inTenant(found.db, found.orgId, (client) => closeReport(client, found.orgId, taskId, "cancelled", "Cancelled with tasks/cancel."));
    try {
      await (await workflow().get(taskId)).terminate();
    } catch (error) {
      // Already finished, or Cloudflare has forgotten it (it keeps finished runs for a few days).
      console.log("workflow not terminated", { orgId: found.orgId, name: (error as Error).name });
    }
    return true;
  },
};

// The task is bound to the company and the user from the verified token, never to the app alone:
// one app serves many people.
export const reportTasks = new TasksExtension(store, {
  principal: (ctx) => {
    const { orgId, userId } = tenantOf(ctx);
    return JSON.stringify({ orgId, userId } satisfies Caller);
  },
});

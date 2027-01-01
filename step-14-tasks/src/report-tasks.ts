import { env } from "cloudflare:workers";
import type { InputResponses } from "@modelcontextprotocol/server";
import { TasksExtension, type CreateTaskParams, type DetailedTask, type Task, type TaskAccess, type TaskStore } from "@modelcontextprotocol/server/ext/tasks";
import { reportView, visibleTo, type ReportRow } from "./report-view";
import { findReport } from "./reports";
import { databaseFor } from "./router";
import { inTenant, resolveTenant, tenantOf } from "./tenant";

// The tailor's counter for MCP Tasks. The slip number (task ID) is the report ID, which is also the
// Workflow's instance ID. Nothing is kept in memory: every tasks/get reads the report's row, so any
// copy of the Worker can answer.

const POLL_MS = 5_000;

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
  const row = await inTenant({ HYPERDRIVE: databaseFor(env, tenant) }, orgId, (client) => findReport(client, orgId, taskId));
  if (!row || !visibleTo(row, userId, tenant.role)) return undefined;
  return { row, role: tenant.role };
}

function toTask(taskId: string, row: ReportRow, role: "admin" | "member"): DetailedTask {
  const base = {
    taskId,
    createdAt: row.created_at.toISOString(),
    lastUpdatedAt: (row.decided_at ?? row.created_at).toISOString(),
    ttlMs: null, // the report's row is kept, so the handle never expires
    pollIntervalMs: POLL_MS,
  };
  switch (row.status) {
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
    return found && toTask(taskId, found.row, found.role);
  },
  // Nothing asks for input yet, so there is nothing to accept.
  async update(taskId: string, _answers: InputResponses, access?: TaskAccess) {
    return (await lookUp(taskId, access)) !== undefined;
  },
  // Acknowledged only. Stopping the Workflow comes with instruction 4.
  async cancel(taskId, access) {
    return (await lookUp(taskId, access)) !== undefined;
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

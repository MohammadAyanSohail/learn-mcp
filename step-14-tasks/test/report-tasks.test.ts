import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { seedCompany } from "../scripts/seed-company";
import { inTenant } from "../src/tenant";
import { asOwner, mcpPost, reply, signUp, tokenFor } from "./helpers";

// MCP Tasks: the report as a task handle, followed with tasks/get.

type Who = { userId: string; orgId: string };

const TASKS = "io.modelcontextprotocol/tasks";

// The 2026-07-28 request: it says what the app can do. `tasks: false` is an app without Tasks.
async function rpc(who: Who, method: string, params: Record<string, unknown> = {}, tasks = true) {
  const meta = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
    "io.modelcontextprotocol/clientCapabilities": { extensions: tasks ? { [TASKS]: {} } : {}, elicitation: { form: {} } },
  };
  const named = typeof params.name === "string" ? params.name : typeof params.taskId === "string" ? params.taskId : undefined;
  return reply(
    await mcpPost(await tokenFor(who), method, { ...params, _meta: meta }, {
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": method,
      ...(named ? { "mcp-name": named } : {}),
    }),
  );
}

const call = async (who: Who, name: string, args: Record<string, unknown>, tasks = true) =>
  (await rpc(who, "tools/call", { name, arguments: args }, tasks)).result;

const getTask = (who: Who, taskId: string) => rpc(who, "tasks/get", { taskId });

async function start(who: Who): Promise<string> {
  const result = await call(who, "generate_sales_report", { fromYear: 2026 });
  expect(result).toMatchObject({ resultType: "task", status: "working" });
  return result.taskId;
}

async function waitsForApproval(who: Who, taskId: string) {
  return vi.waitFor(
    async () => {
      const { result } = await getTask(who, taskId);
      expect(result.statusMessage).toContain("admin");
      return result;
    },
    { timeout: 45_000, interval: 500 },
  );
}

async function company(name: string): Promise<Who> {
  const who = await signUp(`task-${name}@example.com`);
  await seedCompany(asOwner.HYPERDRIVE.connectionString, who.orgId, () => {});
  return who;
}

async function join(orgId: string, name: string): Promise<Who> {
  const who = await signUp(`task-${name}@example.com`);
  await env.AUTH_DB.prepare("UPDATE member SET organizationId = ?, role = 'member' WHERE userId = ?").bind(orgId, who.userId).run();
  return { userId: who.userId, orgId };
}

let shop: Who;
let other: Who;

beforeAll(async () => {
  shop = await company("shop");
  other = await company("other");
}, 60_000);

describe("the report as a task", () => {
  it("is advertised to apps", async () => {
    const { result } = await rpc(shop, "server/discover");
    expect(result.capabilities.extensions).toHaveProperty([TASKS]);
  });

  it("hands out a handle, stays working while it waits for an admin, then completes with the report", async () => {
    const taskId = await start(shop);
    const waiting = await waitsForApproval(shop, taskId);
    expect(waiting).toMatchObject({ taskId, status: "working" });
    expect(waiting.result).toBeUndefined();

    await call(shop, "approve_report", { reportId: taskId });
    const done = await vi.waitFor(
      async () => {
        const { result } = await getTask(shop, taskId);
        expect(result.status).toBe("completed");
        return result;
      },
      { timeout: 45_000, interval: 500 },
    );
    expect(done.result.structuredContent).toMatchObject({ reportId: taskId, status: "published" });
    expect(done.result.structuredContent.summary.orders).toBeGreaterThan(0);
  }, 90_000);

  it("starts nothing for an app without Tasks, and names the tool to use instead", async () => {
    const count = async () => (await reportRows(shop.orgId)).length;
    const before = await count();
    const result = await call(shop, "generate_sales_report", { fromYear: 2026 }, false);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("start_sales_report");
    expect(await count()).toBe(before);
  });
});

async function reportRows(orgId: string) {
  return inTenant(asOwner, orgId, async (client) => (await client.query("SELECT report_id FROM sales_reports WHERE org_id = $1", [orgId])).rows);
}

describe("who may collect", () => {
  it("another company, and another member, are told the task does not exist", async () => {
    const taskId = await start(shop);
    const colleague = await join(shop.orgId, "colleague");
    for (const stranger of [other, colleague]) {
      for (const method of ["tasks/get", "tasks/cancel"]) {
        const answer = await rpc(stranger, method, { taskId });
        expect(answer.error.message, method).toBe("Task not found");
      }
    }
  }, 60_000);

  it("a company admin may follow a member's task", async () => {
    const member = await join(shop.orgId, "starter");
    const taskId = await start(member);
    expect((await getTask(shop, taskId)).result.taskId).toBe(taskId);
  }, 60_000);

  it("an ID that is not a report is simply not found", async () => {
    for (const taskId of ["not-an-id", crypto.randomUUID()]) {
      expect((await getTask(shop, taskId)).error.message).toBe("Task not found");
    }
  });
});

const yes = { "confirm-size": { action: "accept", content: { confirm: true } } };
const no = { "confirm-size": { action: "decline" } };

const update = (who: Who, taskId: string, inputResponses: unknown) => rpc(who, "tasks/update", { taskId, inputResponses });

async function reaches(who: Who, taskId: string, status: string) {
  return vi.waitFor(
    async () => {
      const { result } = await getTask(who, taskId);
      expect(result.status).toBe(status);
      return result;
    },
    { timeout: 45_000, interval: 500 },
  );
}

async function startBig(who: Who): Promise<string> {
  return (await call(who, "generate_sales_report", { fromYear: 2025, toYear: 2026 })).taskId;
}

const workflowStatus = async (id: string) => (await (await (env.SALES_REPORT as unknown as Workflow).get(id)).status()).status;

describe("a report of more than a year", () => {
  it("asks first, stating the size, and builds both years after a yes", async () => {
    const taskId = await startBig(shop);
    const asking = await reaches(shop, taskId, "input_required");
    expect(asking.inputRequests["confirm-size"].params.message).toMatch(/\d+ orders across 24 months/);

    expect((await update(shop, taskId, yes)).error).toBeUndefined();
    const waiting = await waitsForApproval(shop, taskId);
    expect(waiting.status).toBe("working");
    await call(shop, "approve_report", { reportId: taskId });
    const done = await reaches(shop, taskId, "completed");
    expect(done.result.structuredContent).toMatchObject({ year: 2025, toYear: 2026, status: "published" });
  }, 120_000);

  it("is cancelled by a no", async () => {
    const taskId = await startBig(shop);
    await reaches(shop, taskId, "input_required");
    await update(shop, taskId, no);
    expect((await reaches(shop, taskId, "cancelled")).statusMessage).toContain("chose not to go on");
  }, 60_000);

  it("takes the answer only from the person who asked", async () => {
    const member = await join(shop.orgId, "big-member");
    const taskId = await startBig(member);
    await reaches(member, taskId, "input_required");
    // The admin may follow it, but is not asked and may not answer.
    expect((await getTask(shop, taskId)).result).toMatchObject({ status: "working" });
    expect((await update(shop, taskId, yes)).error.message).toContain("Only the person who asked");
    expect((await update(other, taskId, yes)).error.message).toBe("Task not found");
    expect((await getTask(member, taskId)).result.status).toBe("input_required");
  }, 60_000);

  it("is cancelled with a reason if the person was removed while it waited", async () => {
    const leaver = await join(shop.orgId, "leaver");
    const taskId = await startBig(leaver);
    await reaches(leaver, taskId, "input_required");
    await env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ?").bind(leaver.userId).run();
    // The removed person is stopped at the door, so the answer is delivered straight to the Workflow.
    await (await (env.SALES_REPORT as unknown as Workflow).get(taskId)).sendEvent({ type: "report-confirmation", payload: { confirmed: true } });
    expect((await reaches(shop, taskId, "cancelled")).statusMessage).toContain("no longer a member");
  }, 60_000);

  it("refuses too many years, and an app that cannot ask", async () => {
    const tooMany = await call(shop, "generate_sales_report", { fromYear: 2020, toYear: 2026 });
    expect(tooMany.isError).toBe(true);
    const backwards = await call(shop, "generate_sales_report", { fromYear: 2026, toYear: 2025 });
    expect(backwards.isError).toBe(true);
  });
});

describe("cancelling", () => {
  it("terminates the Workflow run, and the report can no longer be approved", async () => {
    const taskId = await start(shop);
    await waitsForApproval(shop, taskId);
    expect((await rpc(shop, "tasks/cancel", { taskId })).error).toBeUndefined();
    expect((await getTask(shop, taskId)).result.status).toBe("cancelled");
    await vi.waitFor(async () => expect(await workflowStatus(taskId)).toBe("terminated"), { timeout: 20_000, interval: 500 });
    expect((await call(shop, "approve_report", { reportId: taskId })).isError).toBe(true);
  }, 60_000);
});

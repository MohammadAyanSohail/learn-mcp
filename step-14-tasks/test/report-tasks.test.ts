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
    "io.modelcontextprotocol/clientCapabilities": { extensions: tasks ? { [TASKS]: {} } : {} },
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
  const result = await call(who, "generate_sales_report", { year: 2026 });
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
    const result = await call(shop, "generate_sales_report", { year: 2026 }, false);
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

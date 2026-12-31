import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { seedCompany } from "../scripts/seed-company";
import { parseCsv } from "../src/csv";
import { withClient } from "../src/db";
import { handleQueue } from "../src/import-consumer";
import { chunk, createImport, importStatus, type ImportMessage } from "../src/imports";
import { inTenant } from "../src/tenant";
import { asOwner, mcpPost, reply, signUp, tokenFor } from "./helpers";

const QUEUE = "learn-mcp-step-13-order-imports";
const HEADER = "customer,product,quantity,order_date,unit_price";
const GOOD = "Lahore Mart,Cooking Oil 5L,2,2026-03-14,2500";

type Who = { userId: string; orgId: string };

async function call(who: Who, name: string, args: Record<string, unknown> = {}) {
  return (await reply(await mcpPost(await tokenFor(who), "tools/call", { name, arguments: args }))).result;
}

const orderCount = (orgId: string) =>
  withClient(asOwner, async (c) => (await c.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId])).rows[0].n as number);

async function company(name: string): Promise<Who> {
  const who = await signUp(`import-${name}@example.com`);
  await seedCompany(asOwner.HYPERDRIVE.connectionString, who.orgId, () => {});
  return who;
}

// An import recorded but not sent, so the test itself plays the queue and controls the order of events.
async function record(who: Who, lines: string[]): Promise<ImportMessage[]> {
  const parsed = parseCsv([HEADER, ...lines].join("\n"));
  if ("problem" in parsed) throw new Error(parsed.problem);
  const importId = crypto.randomUUID();
  await inTenant(asOwner, who.orgId, (c) => createImport(c, who.orgId, who.userId, importId, parsed.rows.length));
  return chunk(parsed.rows).map((rows) => ({ orgId: who.orgId, userId: who.userId, requestId: "test", importId, rows }));
}

async function deliver(body: unknown, queue = QUEUE) {
  const batch = createMessageBatch(queue, [{ id: crypto.randomUUID(), timestamp: new Date(), attempts: 1, body }]);
  const ctx = createExecutionContext();
  await handleQueue(batch, env);
  return getQueueResult(batch, ctx);
}

const statusOf = (who: Who, importId: string) => inTenant(asOwner, who.orgId, (c) => importStatus(c, who.orgId, who.userId, importId));

let shop: Who;
let other: Who;

beforeAll(async () => {
  shop = await company("shop");
  other = await company("other");
});

describe("CSV", () => {
  it("checks the header and the size, and reads quoted values", () => {
    expect(parseCsv("a,b\n1,2")).toHaveProperty("problem");
    expect(parseCsv(HEADER)).toHaveProperty("problem");
    expect(parseCsv([HEADER, ...Array(1001).fill(GOOD)].join("\n"))).toHaveProperty("problem");
    const parsed = parseCsv(`\uFEFF${HEADER}\r\n"Ali, ""Sons""",Tea,1,,\r\n\r\n`);
    expect(parsed).toEqual({ rows: [{ row: 1, customer: 'Ali, "Sons"', product: "Tea", quantity: "1", orderDate: "", unitPrice: "" }] });
  });
});

describe("bulk import through the real queue", () => {
  it("answers at once, imports the good rows and reports the bad ones", async () => {
    const before = await orderCount(shop.orgId);
    const csv = [HEADER, ...Array(60).fill(GOOD), "Lahore Mart,Flying Carpet,1,,", "Nobody,Cooking Oil 5L,1,,", "Lahore Mart,Cooking Oil 5L,0,2026-02-30,"].join("\n");
    const started = await call(shop, "bulk_import_orders", { csv });
    expect(started.structuredContent.totalRows).toBe(63);
    const { importId } = started.structuredContent;

    const status = await vi.waitFor(
      async () => {
        const result = (await call(shop, "get_import_status", { importId })).structuredContent;
        expect(result.finished).toBe(true);
        return result;
      },
      { timeout: 90_000, interval: 500 }, // Neon can be slow from far away
    );
    expect(status).toMatchObject({ status: "finished", rowsDone: 60, rowsFailed: 3 });
    expect(status.failures.map((f: { row: number }) => f.row)).toEqual([61, 62, 63]);
    expect(await orderCount(shop.orgId)).toBe(before + 60);
  });

  it("is for admins only", async () => {
    const member = await signUp("import-member@example.com");
    await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE userId = ?").bind(member.userId).run();
    const result = await call(member, "bulk_import_orders", { csv: `${HEADER}\n${GOOD}` });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("403");
  });
});

describe("the consumer", () => {
  it("creates nothing twice when a message is delivered twice", async () => {
    const before = await orderCount(shop.orgId);
    const [message] = await record(shop, [GOOD, GOOD]);
    await deliver(message);
    await deliver(message);
    expect(await orderCount(shop.orgId)).toBe(before + 2);
    expect(await statusOf(shop, message.importId)).toMatchObject({ status: "finished", rowsDone: 2, rowsFailed: 0 });
  });

  it.each([
    ["removed", "DELETE FROM member WHERE userId = ?", "no longer a member"],
    ["demoted", "UPDATE member SET role = 'member' WHERE userId = ?", "no longer a company admin"],
  ])("refuses the remaining batches when the user is %s mid-import", async (name, sql, reason) => {
    const leaver = await company(name);
    const before = await orderCount(leaver.orgId);
    const [first, second] = await record(leaver, Array(70).fill(GOOD));
    await deliver(first);
    await env.AUTH_DB.prepare(sql).bind(leaver.userId).run();
    const result = await deliver(second);

    expect(result.explicitAcks).toHaveLength(1); // refused for good, not retried
    expect(await orderCount(leaver.orgId)).toBe(before + 50);
    const status = await statusOf(leaver, first.importId);
    expect(status).toMatchObject({ status: "refused", finished: true, rowsDone: 50 });
    expect(status!.refusedReason).toContain(reason);
  });

  it("marks the rows failed when a message reaches the dead-letter queue", async () => {
    const [message] = await record(shop, [GOOD]);
    await deliver(message, `${QUEUE}-dlq`);
    expect(await statusOf(shop, message.importId)).toMatchObject({ status: "finished", rowsDone: 0, rowsFailed: 1 });
  });

  it("retries on a database problem, and drops a message it cannot read", async () => {
    const [message] = await record(shop, [GOOD]);
    await env.AUTH_DB.prepare("INSERT INTO tenants (org_id, tier, database_binding) VALUES (?, 'enterprise', 'NOT_CONFIGURED')").bind(shop.orgId).run();
    try {
      expect((await deliver(message)).retryMessages).toHaveLength(1);
    } finally {
      await env.AUTH_DB.prepare("DELETE FROM tenants WHERE org_id = ?").bind(shop.orgId).run();
    }
    expect((await deliver({ nonsense: true })).explicitAcks).toHaveLength(1);
  });
});

describe("tenant isolation", () => {
  it("a message can't write another company's import, or into another company", async () => {
    const [message] = await record(shop, [GOOD]);
    const before = await orderCount(other.orgId);
    // The other company's admin, claiming the shop's import.
    await deliver({ ...message, orgId: other.orgId, userId: other.userId });
    // The other company's admin, claiming to act in the shop.
    await deliver({ ...message, userId: other.userId });
    expect(await orderCount(other.orgId)).toBe(before);
    expect(await statusOf(shop, message.importId)).toMatchObject({ rowsDone: 0, rowsFailed: 0 });
  });

  it("another company can't read the status", async () => {
    const [message] = await record(shop, [GOOD]);
    const result = await call(other, "get_import_status", { importId: message.importId });
    expect(result.isError).toBe(true);
  });
});

import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../scripts/seed-company";
import { withClient } from "../src/db";
import { writeOrder } from "../src/sales";
import { inTenant } from "../src/tenant";
import { asOwner, mcpPost, reply, signUp, tokenFor } from "./helpers";

// create_order through the real MCP endpoint. Wayne has the demo data (360 orders); Stark has
// none, and must not be able to order for Wayne's customers or see their names.

async function call(token: string, name: string, args: Record<string, unknown> = {}) {
  return (await reply(await mcpPost(token, "tools/call", { name, arguments: args }))).result;
}

const count = async (orgId: string) =>
  withClient(asOwner, async (c) => {
    const { rows } = await c.query(
      "SELECT (SELECT count(*) FROM orders WHERE org_id = $1)::int AS orders, (SELECT count(*) FROM order_items WHERE org_id = $1)::int AS items",
      [orgId],
    );
    return rows[0] as { orders: number; items: number };
  });

let wayne: { userId: string; orgId: string };
let wayneToken: string;
let starkToken: string;

beforeAll(async () => {
  wayne = await signUp("orders-wayne@example.com");
  const stark = await signUp("orders-stark@example.com");
  await seedCompany(asOwner.HYPERDRIVE.connectionString, wayne.orgId, () => {});
  wayneToken = await tokenFor(wayne);
  starkToken = await tokenFor(stark);
});

describe("create_order", () => {
  it("creates the order and its lines, priced at today's list price", async () => {
    const before = await count(wayne.orgId);
    const result = await call(wayneToken, "create_order", {
      customer: "lahore mart",
      lines: [
        { product: "Black Tea 950g", quantity: 2 },
        { product: "cooking oil 5l", quantity: 1 },
      ],
      orderDate: "2026-12-01",
    });
    expect(result.isError).toBeFalsy();
    const order = result.structuredContent;
    expect(order).toMatchObject({ orderNumber: "SO-1361", orderDate: "2026-12-01", customer: "Lahore Mart", replayed: false });
    expect(order.lines[0]).toEqual({ product: "Black Tea 950g", quantity: 2, unitPrice: 1942.5, lineTotal: 3885 });
    expect(order.total).toBeCloseTo(order.lines[0].lineTotal + order.lines[1].lineTotal, 2);
    expect(await count(wayne.orgId)).toEqual({ orders: before.orders + 1, items: before.items + 2 });
  });

  it("turns a retry with the same clientRequestId into the first order, not a second one", async () => {
    const args = { customer: "Indus Traders", lines: [{ product: "White Sugar 5kg", quantity: 3 }], clientRequestId: crypto.randomUUID() };
    const first = await call(wayneToken, "create_order", args);
    const before = await count(wayne.orgId);
    const retry = await call(wayneToken, "create_order", args);
    expect(retry.structuredContent.replayed).toBe(true);
    expect(retry.structuredContent.orderNumber).toBe(first.structuredContent.orderNumber);
    expect(await count(wayne.orgId)).toEqual(before);
  });
});

describe("one transaction", () => {
  it("rolls back the order and its earlier lines when a later line fails", async () => {
    const before = await count(wayne.orgId);
    const customerId = await withClient(asOwner, async (c) => (await c.query("SELECT min(customer_id) AS id FROM customers WHERE org_id = $1", [wayne.orgId])).rows[0].id);
    const productId = await withClient(asOwner, async (c) => (await c.query("SELECT min(product_id) AS id FROM products WHERE org_id = $1", [wayne.orgId])).rows[0].id);
    // Line 1 is fine; line 2 names a product that doesn't exist, so it fails after line 1 was written.
    const plan = { customerId, lines: [{ productId, quantity: 1 }, { productId: 999999, quantity: 1 }], orderDate: null, clientRequestId: null };
    await expect(inTenant(env, wayne.orgId, (c) => writeOrder(c, wayne.orgId, plan))).rejects.toThrow(/line 2/);
    expect(await count(wayne.orgId)).toEqual(before); // no order, and no orphan line 1
  });
});

describe("validation errors the model can recover from", () => {
  it("lists the valid product names for an unknown product, and creates nothing", async () => {
    const before = await count(wayne.orgId);
    const result = await call(wayneToken, "create_order", { customer: "Lahore Mart", lines: [{ product: "Green Tea", quantity: 1 }] });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/Unknown product\(s\) "Green Tea".*Cooking Oil 5L/);
    expect(await count(wayne.orgId)).toEqual(before);
  });

  it("lists the customers for an unknown customer", async () => {
    const result = await call(wayneToken, "create_order", { customer: "Nobody Ltd", lines: [{ product: "Cooking Oil 5L", quantity: 1 }] });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/No customer called "Nobody Ltd".*Lahore Mart/);
  });

  it("refuses bad shapes before touching the database", async () => {
    const base = { customer: "Lahore Mart" };
    const bad = [
      { ...base, lines: [] }, // no lines
      { ...base, lines: [{ product: "Cooking Oil 5L", quantity: 0 }] }, // zero units
      { ...base, lines: [{ product: "Cooking Oil 5L", quantity: 1.5 }] }, // not a whole number
      { ...base, lines: [{ product: "Cooking Oil 5L", quantity: 1 }, { product: "cooking oil 5l", quantity: 2 }] }, // same product twice
      { ...base, lines: [{ product: "Cooking Oil 5L", quantity: 1 }], orderDate: "2999-01-01" }, // future
      { ...base, lines: [{ product: "Cooking Oil 5L", quantity: 1 }], clientRequestId: "not-a-uuid" },
    ];
    const before = await count(wayne.orgId);
    for (const args of bad) expect((await call(wayneToken, "create_order", args)).isError, JSON.stringify(args)).toBe(true);
    expect(await count(wayne.orgId)).toEqual(before);
  });
});

describe("company isolation", () => {
  it("won't let another company order for Wayne's customer or see Wayne's names", async () => {
    const before = await count(wayne.orgId);
    const result = await call(starkToken, "create_order", { customer: "Lahore Mart", lines: [{ product: "Cooking Oil 5L", quantity: 1 }] });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/no customers yet/);
    expect(result.content[0].text).not.toMatch(/Indus Traders/);
    expect(await count(wayne.orgId)).toEqual(before);
  });

  it("has no input that names a company, and the right annotations", async () => {
    const { result } = await reply(await mcpPost(wayneToken, "tools/list", {}));
    const tool = result.tools.find((t: { name: string }) => t.name === "create_order");
    expect(Object.keys(tool.inputSchema.properties).join(",")).not.toMatch(/org|company|tenant|user/i);
    expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
  });
});

import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../scripts/seed-company";
import { asOwner, mcpPost, reply, signUp, tokenFor } from "./helpers";

// list_orders and get_sales_summary through the real MCP endpoint. Initech gets a copy of the demo
// data (360 orders in 2026); Umbrella has none, so it must see nothing of Initech's.

async function call(token: string, name: string, args: Record<string, unknown> = {}) {
  return (await reply(await mcpPost(token, "tools/call", { name, arguments: args }))).result;
}

type Order = { orderNumber: string; orderDate: string; customer: string; city: string; lines: number; total: number };

// Follows nextCursor until the last page, and returns every order seen.
async function allPages(token: string, args: Record<string, unknown>): Promise<Order[]> {
  const seen: Order[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 50; page++) {
    const { structuredContent, isError } = await call(token, "list_orders", { ...args, ...(cursor ? { cursor } : {}) });
    expect(isError).toBeFalsy();
    seen.push(...structuredContent.orders);
    if (!structuredContent.nextCursor) return seen;
    cursor = structuredContent.nextCursor;
  }
  throw new Error("more than 50 pages: pagination is not ending");
}

let initech: string;
let umbrella: string;

beforeAll(async () => {
  const i = await signUp("list-initech@example.com");
  const u = await signUp("list-umbrella@example.com");
  await seedCompany(asOwner.HYPERDRIVE.connectionString, i.orgId, () => {});
  initech = await tokenFor(i);
  umbrella = await tokenFor(u);
});

describe("list_orders", () => {
  it("says how many orders match in all, the same on every page", async () => {
    const all = await call(initech, "list_orders", { limit: 5 });
    const next = await call(initech, "list_orders", { limit: 5, cursor: all.structuredContent.nextCursor });
    expect(all.structuredContent.totalOrders).toBe(360);
    expect(next.structuredContent.totalOrders).toBe(360);
    const lahore = await call(initech, "list_orders", { limit: 50, customer: "lahore" });
    expect(lahore.structuredContent.totalOrders).toBeLessThan(360);
  });

  it("visits every order exactly once when paging, newest first", async () => {
    const orders = await allPages(initech, { limit: 50 });
    expect(orders).toHaveLength(360);
    expect(new Set(orders.map((o) => o.orderNumber)).size).toBe(360);
    const dates = orders.map((o) => o.orderDate);
    expect(dates).toEqual([...dates].sort().reverse());
  });

  it("stops at the limit and hands back a cursor", async () => {
    const { structuredContent } = await call(initech, "list_orders", { limit: 5 });
    expect(structuredContent.orders).toHaveLength(5);
    expect(structuredContent.nextCursor).toEqual(expect.any(String));
    expect(structuredContent.orders[0]).not.toHaveProperty("orderId"); // internal keys stay in the cursor
  });

  it("narrows by date range, customer and product", async () => {
    const march = await allPages(initech, { from: "2026-03-01", to: "2026-03-31" });
    expect(march).toHaveLength(31);
    expect(march.every((o) => o.orderDate.startsWith("2026-03"))).toBe(true);

    const lahore = await allPages(initech, { customer: "LAHORE" });
    expect(lahore).toHaveLength(32);
    expect(lahore.every((o) => o.customer === "Lahore Mart")).toBe(true);

    expect(await allPages(initech, { product: "cooking oil" })).toHaveLength(50);
    // % is a plain character, not a wildcard: no customer name contains it.
    expect(await allPages(initech, { customer: "%" })).toHaveLength(0);
  });

  it("refuses a cursor used with different filters, and a made-up cursor", async () => {
    const first = await call(initech, "list_orders", { customer: "lahore", limit: 5 });
    const changed = await call(initech, "list_orders", { customer: "indus", limit: 5, cursor: first.structuredContent.nextCursor });
    expect(changed.isError).toBe(true);
    expect(changed.content[0].text).toMatch(/different filters/);
    const forged = await call(initech, "list_orders", { cursor: "not-a-real-cursor" });
    expect(forged.isError).toBe(true);
  });

  it("refuses a date range that runs backwards and an impossible date", async () => {
    expect((await call(initech, "list_orders", { from: "2026-05-01", to: "2026-04-01" })).isError).toBe(true);
    expect((await call(initech, "list_orders", { from: "2026-02-30" })).isError).toBe(true);
  });
});

describe("get_sales_summary", () => {
  it("gives totals for the whole range that equal the sum of all groups", async () => {
    const { structuredContent } = await call(initech, "get_sales_summary", { groupBy: "month", limit: 50 });
    expect(structuredContent.groups).toHaveLength(12);
    expect(structuredContent.truncated).toBe(false);
    expect(structuredContent.totals.orders).toBe(360);
    const sum = structuredContent.groups.reduce((t: number, g: { revenue: number }) => t + g.revenue, 0);
    expect(sum).toBeCloseTo(structuredContent.totals.revenue, 2);
  });

  it("agrees with answer_business_question and flags a cut-off list", async () => {
    const top = await call(initech, "get_sales_summary", { groupBy: "product", limit: 3 });
    expect(top.structuredContent.truncated).toBe(true);
    const question = await call(initech, "answer_business_question", { question: "top_products", limit: 3 });
    expect(top.structuredContent.groups).toEqual(question.structuredContent.rows);
    const all = await call(initech, "get_sales_summary", { groupBy: "customer", limit: 50 });
    expect(top.structuredContent.totals).toEqual(all.structuredContent.totals); // totals ignore the limit
  });

  it("limits to the date range", async () => {
    const { structuredContent } = await call(initech, "get_sales_summary", { groupBy: "month", from: "2026-03-01", to: "2026-03-31" });
    expect(structuredContent.groups).toHaveLength(1);
    expect(structuredContent.groups[0].month).toBe("2026-03");
    expect(structuredContent.totals.orders).toBe(31);
  });
});

// Some clients give the model only the text part of a result. These tests never look at
// structuredContent, so they fail if the text alone isn't enough to page or to read every row.
describe("a client that sees only the text", () => {
  const textOf = async (name: string, args: Record<string, unknown>) => (await call(initech, name, args)).content[0].text as string;

  it.each([
    [{ customer: "lahore", limit: 20 }, 32, 2],
    [{ limit: 50 }, 360, 8], // more rows per page than the old text showed
  ])("can page through list_orders %j with no overlap and no gap", async (args, total, pages) => {
    const seen: string[] = [];
    let cursor: string | undefined;
    let page = 0;
    do {
      const text = await textOf("list_orders", { ...args, ...(cursor ? { cursor } : {}) });
      const numbers = [...text.matchAll(/^- (SO-\d+) /gm)].map((m) => m[1]);
      expect(numbers).toHaveLength(Number(text.match(/^(\d+) order/)![1])); // every order it counts is listed
      seen.push(...numbers);
      cursor = text.match(/cursor: (\S+)$/)?.[1];
      page++;
    } while (cursor && page < 20);
    expect(page).toBe(pages);
    expect(seen).toHaveLength(total);
    expect(new Set(seen).size).toBe(total);
  });

  it("gets every group get_sales_summary returns, and is told when there are more", async () => {
    const cut = await textOf("get_sales_summary", { groupBy: "product", limit: 3 });
    expect(cut.match(/^- /gm)).toHaveLength(3);
    expect(cut).toMatch(/Truncated: only 3 product groups/);
    const all = await textOf("get_sales_summary", { groupBy: "product", limit: 50 });
    expect(all.match(/^- /gm)!.length).toBeGreaterThan(3);
    expect(all).not.toMatch(/Truncated/);
  });
});

describe("company isolation", () => {
  it("shows another company none of Initech's orders or sales, even with Initech's cursor", async () => {
    expect((await call(umbrella, "list_orders", {})).structuredContent.orders).toEqual([]);
    const initechPage = await call(initech, "list_orders", { limit: 5 });
    const withTheirCursor = await call(umbrella, "list_orders", { limit: 5, cursor: initechPage.structuredContent.nextCursor });
    expect(withTheirCursor.isError).toBeFalsy(); // a cursor is only a position, not a key to anything
    expect(withTheirCursor.structuredContent.orders).toEqual([]);
    const summary = await call(umbrella, "get_sales_summary", { groupBy: "customer" });
    expect(summary.structuredContent.groups).toEqual([]);
    expect(summary.structuredContent.totals).toEqual({ orders: 0, revenue: 0 });
  });

  it("has no input that names a company", async () => {
    const { result } = await reply(await mcpPost(initech, "tools/list", {}));
    for (const name of ["list_orders", "get_sales_summary"]) {
      const tool = result.tools.find((t: { name: string }) => t.name === name);
      expect(Object.keys(tool.inputSchema.properties).join(",")).not.toMatch(/org|company|tenant|user/i);
    }
  });
});

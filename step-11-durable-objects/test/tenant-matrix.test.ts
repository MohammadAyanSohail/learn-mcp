import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../scripts/seed-company";
import { withClient } from "../src/db";
import {
  answer,
  compare,
  COMPARISON_NAMES,
  describeSchema,
  GROUPING_NAMES,
  listOrders,
  planOrder,
  QUESTION_NAMES,
  summarize,
  writeOrder,
} from "../src/sales";
import { inTenant } from "../src/tenant";
import { asOwner, mcpPost, reply, signUp, tokenFor } from "./helpers";

// The data matrix (book lesson 19.12): act as one company (Alpha) against every table and every
// tool, while another company (Beta) has the same kind of data, and check Alpha never sees, changes
// or creates a row of Beta's. Then a query check, which catches what the matrix can't.

const BUSINESS = ["categories", "products", "customers", "orders", "order_items"] as const;

async function call(token: string, name: string, args: Record<string, unknown> = {}) {
  return (await reply(await mcpPost(token, "tools/call", { name, arguments: args }))).result;
}

// As app_connector with a company set, like forTenant, but always rolled back: the matrix tries
// writes against Beta's rows and must leave nothing behind whatever happens.
async function asCompanyRolledBack<T>(orgId: string, work: (c: Client) => Promise<T>): Promise<T> {
  return withClient(env, async (c) => {
    await c.query("BEGIN");
    try {
      await c.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      return await work(c);
    } finally {
      await c.query("ROLLBACK");
    }
  });
}

// The same as the owner, who has BYPASSRLS: no policy hides anything, so only each query's own
// "WHERE org_id = $1" keeps companies apart.
async function asOwnerRolledBack<T>(work: (c: Client) => Promise<T>): Promise<T> {
  return withClient(asOwner, async (c) => {
    await c.query("BEGIN");
    try {
      return await work(c);
    } finally {
      await c.query("ROLLBACK");
    }
  });
}

const ownerCount = (table: string, orgId: string) =>
  withClient(asOwner, async (c) => (await c.query(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [orgId])).rows[0].n as number);

// An error code from Postgres, or "ok" if the statement ran.
async function attempt(c: Client, sql: string, params: unknown[]): Promise<string> {
  await c.query("SAVEPOINT try");
  try {
    await c.query(sql, params);
    await c.query("RELEASE SAVEPOINT try");
    return "ok";
  } catch (error) {
    await c.query("ROLLBACK TO SAVEPOINT try");
    return String((error as { code?: string }).code);
  }
}

let alpha: { userId: string; orgId: string };
let beta: { userId: string; orgId: string };
let alphaToken: string;
let ids: { categoryId: number; productId: number; customerId: number; orderId: number };

beforeAll(async () => {
  alpha = await signUp("matrix-alpha@example.com");
  beta = await signUp("matrix-beta@example.com");
  await seedCompany(asOwner.HYPERDRIVE.connectionString, alpha.orgId, () => {});
  await seedCompany(asOwner.HYPERDRIVE.connectionString, beta.orgId, () => {});
  alphaToken = await tokenFor(alpha);
  ids = await withClient(asOwner, async (c) => {
    const q = async (sql: string) => (await c.query(sql, [beta.orgId])).rows[0].id as number;
    return {
      categoryId: await q("SELECT min(category_id) AS id FROM categories WHERE org_id = $1"),
      productId: await q("SELECT min(product_id) AS id FROM products WHERE org_id = $1"),
      customerId: await q("SELECT min(customer_id) AS id FROM customers WHERE org_id = $1"),
      orderId: await q("SELECT min(order_id) AS id FROM orders WHERE org_id = $1"),
    };
  });
}, 60_000); // two companies to seed

describe("matrix, every table: Alpha acting directly against Beta's rows", () => {
  it.each([...BUSINESS, "staging.flat_sales"])("%s: Alpha sees exactly its own rows, with no WHERE at all", async (table) => {
    const own = await ownerCount(table, alpha.orgId);
    expect(own).toBeGreaterThan(0);
    const seen = await asCompanyRolledBack(alpha.orgId, async (c) => (await c.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n);
    expect(seen).toBe(own);
    const ofBeta = await asCompanyRolledBack(alpha.orgId, async (c) => (await c.query(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [beta.orgId])).rows[0].n);
    expect(ofBeta).toBe(0);
  });

  it.each(BUSINESS)("%s: Alpha can't update or delete Beta's rows", async (table) => {
    const changed = await asCompanyRolledBack(alpha.orgId, async (c) => ({
      updated: (await c.query(`UPDATE ${table} SET org_id = org_id WHERE org_id = $1`, [beta.orgId])).rowCount,
      deleted: (await c.query(`DELETE FROM ${table} WHERE org_id = $1`, [beta.orgId])).rowCount,
    }));
    expect(changed).toEqual({ updated: 0, deleted: 0 });
  });

  // One insert per table that would be valid for Beta (its foreign keys point at Beta's own rows).
  const insertFor = (orgId: string) => ({
    categories: ["INSERT INTO categories (org_id, category_id, name) VALUES ($1, 9001, 'Matrix')", [orgId]],
    products: ["INSERT INTO products (org_id, product_id, category_id, name, list_price) VALUES ($1, 9001, $2, 'Matrix', 1)", [orgId, ids.categoryId]],
    customers: ["INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 9001, 'Matrix', 'm@example.com', 'X')", [orgId]],
    orders: ["INSERT INTO orders (org_id, order_id, order_number, customer_id, order_date) VALUES ($1, 9001, 'SO-M', $2, '2026-01-01')", [orgId, ids.customerId]],
    order_items: ["INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, $2, 99, $3, 1, 1)", [orgId, ids.orderId, ids.productId]],
  }) as Record<(typeof BUSINESS)[number], [string, unknown[]]>;

  it.each(BUSINESS)("%s: Alpha can't insert a row for Beta, but can for itself", async (table) => {
    const result = await asCompanyRolledBack(alpha.orgId, async (c) => ({
      forBeta: await attempt(c, ...insertFor(beta.orgId)[table]),
    }));
    expect(result.forBeta).toBe("42501"); // new row violates row-level security policy (WITH CHECK)
    const forItself = await withClient(env, async (c) => {
      await c.query("BEGIN");
      try {
        await c.query("SELECT set_config('app.tenant_id', $1, true)", [beta.orgId]);
        return await attempt(c, ...insertFor(beta.orgId)[table]);
      } finally {
        await c.query("ROLLBACK");
      }
    });
    expect(forItself).toBe("ok");
  });

  it("Alpha can't move one of its own rows over to Beta", async () => {
    const code = await asCompanyRolledBack(alpha.orgId, (c) => attempt(c, "UPDATE categories SET org_id = $1 WHERE org_id = $2", [beta.orgId, alpha.orgId]));
    expect(code).toBe("42501");
  });

  it("with no company set, a query sees nothing and can write nothing (fails closed)", async () => {
    const result = await withClient(env, async (c) => {
      await c.query("BEGIN");
      try {
        return {
          seen: (await c.query("SELECT count(*)::int AS n FROM orders")).rows[0].n,
          insert: await attempt(c, ...insertFor(alpha.orgId).categories),
        };
      } finally {
        await c.query("ROLLBACK");
      }
    });
    expect(result).toEqual({ seen: 0, insert: "42501" });
  });
});

describe("matrix, every tool: Alpha through MCP", () => {
  it("each tool sees Alpha's data, all of it, and nothing of Beta's", async () => {
    const orders = await ownerCount("orders", alpha.orgId);

    expect((await call(alphaToken, "whoami")).structuredContent.orgId).toBe(alpha.orgId);

    const schema = (await call(alphaToken, "describe_schema")).structuredContent.tables;
    expect(schema.find((t: { table: string }) => t.table === "orders").rowsInYourCompany).toBe(orders);

    const average = (await call(alphaToken, "answer_business_question", { question: "average_order_value" })).structuredContent.rows[0];
    expect(average.orders).toBe(orders);

    const flat = (await call(alphaToken, "compare_designs", { comparison: "rows_needed" })).structuredContent;
    expect(flat.normalized[0].orders).toBe(orders);

    let listed = 0;
    let cursor: string | undefined;
    do {
      const page = (await call(alphaToken, "list_orders", { limit: 50, ...(cursor ? { cursor } : {}) })).structuredContent;
      listed += page.orders.length;
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(listed).toBe(orders);

    expect((await call(alphaToken, "get_sales_summary", { groupBy: "customer" })).structuredContent.totals.orders).toBe(orders);

    // The order form's drop-down lists: exactly Alpha's own customers and products.
    const form = (await call(alphaToken, "open_order_form")).structuredContent;
    expect(form.customers).toHaveLength(await ownerCount("customers", alpha.orgId));
    expect(form.products).toHaveLength(await ownerCount("products", alpha.orgId));
  });

  it("create_order writes only to Alpha", async () => {
    const before = { alpha: await ownerCount("orders", alpha.orgId), beta: await ownerCount("orders", beta.orgId) };
    const result = await call(alphaToken, "create_order", { customer: "Lahore Mart", lines: [{ product: "Cooking Oil 5L", quantity: 1 }] });
    expect(result.isError).toBeFalsy();
    expect({ alpha: await ownerCount("orders", alpha.orgId), beta: await ownerCount("orders", beta.orgId) }).toEqual({ alpha: before.alpha + 1, beta: before.beta });
  });

  it("gives the same 'not found' for another company's customer as for one that doesn't exist", async () => {
    const gamma = await signUp("matrix-gamma@example.com"); // no data of its own
    const token = await tokenFor(gamma);
    const order = (customer: string) => call(token, "create_order", { customer, lines: [{ product: "Cooking Oil 5L", quantity: 1 }] });
    const real = (await order("Lahore Mart")).content[0].text; // exists, but in Alpha and Beta
    const fake = (await order("Nowhere Mart")).content[0].text; // exists nowhere
    expect(real.replace("Lahore Mart", "X")).toBe(fake.replace("Nowhere Mart", "X"));
  });
});

// The matrix can't catch a query that forgets "WHERE org_id = $1": row-level security still hides
// Beta's rows, so the answer comes out right. This check runs every data function twice for Alpha:
// once as app_connector under RLS, and once as the owner, who bypasses RLS. If a query has lost its
// own company filter, the owner's run picks up Beta's rows too, and the two answers differ.
describe("query check: every query filters on the company by itself", () => {
  const both = async <T>(work: (c: Client) => Promise<T>) => ({
    underRls: await asCompanyRolledBack(alpha.orgId, work),
    bypassingRls: await asOwnerRolledBack(work),
  });
  const same = async <T>(label: string, work: (c: Client) => Promise<T>) => {
    const { underRls, bypassingRls } = await both(work);
    expect(bypassingRls, label).toEqual(underRls);
  };

  it("describe_schema", () => same("describe_schema", (c) => describeSchema(c, alpha.orgId)));
  it.each(QUESTION_NAMES)("answer_business_question: %s", (q) => same(q, (c) => answer(c, alpha.orgId, q, 5)));
  it.each(COMPARISON_NAMES)("compare_designs: %s", (name) => same(name, (c) => compare(c, alpha.orgId, name)));
  it.each(GROUPING_NAMES)("get_sales_summary by %s", (g) => same(g, (c) => summarize(c, alpha.orgId, g, {}, 50)));
  it("list_orders", () => same("list_orders", (c) => listOrders(c, alpha.orgId, { customer: "lahore" }, null, 50)));
  it("create_order: planning and writing", () =>
    same("create_order", async (c) => {
      const plan = await planOrder(c, alpha.orgId, { customer: "Lahore Mart", lines: [{ product: "Cooking Oil 5L", quantity: 2 }], orderDate: "2026-12-01" });
      if ("problem" in plan) return plan;
      return writeOrder(c, alpha.orgId, plan);
    }));
});

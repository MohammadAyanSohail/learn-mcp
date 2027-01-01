import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../../scripts/seed-company";
import { withClient } from "../../src/db";
import { inTenant } from "../../src/tenant";
import { asEnterpriseOwner, asOwner, BASE, mcpPost, reply, signUp, tokenFor } from "../helpers";

// The cross-tenant suite (book lesson 19.12): act as one company and try every way to reach another.
// Company A is on the shared tier, company B is an enterprise company with its own database, and
// company C is a second shared company, so row-level security is tested inside one database too.
// Every attempt must fail.

type Company = { userId: string; orgId: string; database: typeof asOwner; secret: string };
let a: Company;
let b: Company;
let c: Company;

const call = async (who: Company, name: string, args: Record<string, unknown> = {}) =>
  (await reply(await mcpPost(await tokenFor(who), "tools/call", { name, arguments: args }))).result;

// Each company gets the sample sales, one customer and order that only it has, and its own settings.
async function company(name: string, database: typeof asOwner, enterprise = false): Promise<Company> {
  const who = await signUp(`tenancy-${name}@example.com`);
  if (enterprise) {
    await env.AUTH_DB.prepare("INSERT INTO tenants (org_id, tier, database_binding) VALUES (?, 'enterprise', 'HYPERDRIVE_ENTERPRISE')")
      .bind(who.orgId)
      .run();
  }
  await seedCompany(database.HYPERDRIVE.connectionString, who.orgId, () => {});
  const secret = `Secret ${name} Traders`;
  await withClient(database, async (db) => {
    await db.query("INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 8000, $2, $3, 'Lahore')", [who.orgId, secret, `${name}@secret.example`]);
    await db.query("INSERT INTO orders (org_id, order_id, order_number, customer_id, order_date) VALUES ($1, 8000, $2, 8000, '2026-12-31')", [who.orgId, `SO-SECRET-${name}`]);
    // With a line: the order list and the sales totals only count orders that have lines.
    await db.query(
      "INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) SELECT $1, 8000, 1, min(product_id), 1, 1 FROM products WHERE org_id = $1",
      [who.orgId],
    );
  });
  const result = { ...who, database, secret };
  await call(result, "update_company_settings", { salesThreshold: 1000 + name.charCodeAt(0) });
  return result;
}

beforeAll(async () => {
  a = await company("a", asOwner);
  b = await company("b", asEnterpriseOwner, true);
  c = await company("c", asOwner);
}, 90_000);

// Everything a company's read tools return, as one string to search.
async function everythingSeenBy(who: Company): Promise<string> {
  const calls: [string, Record<string, unknown>?][] = [
    ["whoami"],
    ["list_company_members"],
    ["list_my_companies"],
    ["get_company_settings"],
    ["describe_schema"],
    ["list_orders", { limit: 50 }],
    ["get_sales_summary", { groupBy: "customer", limit: 50 }],
    ["answer_business_question", { question: "top_customers", limit: 20 }],
    ["answer_business_question", { question: "largest_orders", limit: 20 }],
    ["compare_designs", { comparison: "customer_cities" }],
    ["open_order_form"], // what the order form's drop-down lists are filled from
  ];
  const results = [];
  for (const [name, args] of calls) {
    const result = await call(who, name, args);
    expect(result.isError, name).toBeFalsy();
    results.push(result);
  }
  return JSON.stringify(results);
}

describe("every read tool", () => {
  it.each([
    ["a (shared)", () => a, () => [b, c]],
    ["b (enterprise)", () => b, () => [a, c]],
  ])("%s sees its own data and nothing of the others", async (_label, me, others) => {
    const seen = await everythingSeenBy(me());
    expect(seen).toContain(me().secret);
    expect(seen).toContain("SO-SECRET-" + me().secret.split(" ")[1]); // or the check below proves nothing
    for (const other of others()) {
      for (const value of [other.secret, other.orgId, other.userId, "SO-SECRET-" + other.secret.split(" ")[1]]) {
        expect(seen).not.toContain(value);
      }
    }
  });
});

describe("guessing", () => {
  it("can't order for another company's customer", async () => {
    for (const [me, target] of [[a, b], [a, c], [b, a]]) {
      const result = await call(me, "create_order", { customer: target.secret, lines: [{ product: "Cooking Oil 5L", quantity: 1 }] });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toBeUndefined();
    }
  });

  it("can't find another company's order number or product through a filter", async () => {
    const result = await call(a, "list_orders", { customer: b.secret });
    expect(result.structuredContent.orders).toEqual([]);
  });

  it("gets only its own orders with another company's paging cursor", async () => {
    const theirs = (await call(c, "list_orders", { limit: 1 })).structuredContent.nextCursor;
    const mine = JSON.stringify(await call(a, "list_orders", { limit: 50, cursor: theirs }));
    expect(mine).not.toContain("SO-SECRET-c");
    expect(mine).not.toContain(c.secret);
  });

  // The resources are the four screens and the two skills. The list and the screens are the same for
  // every company; company-playbook's content differs (test/skills.test.ts checks that side).
  it("serves the same screens to every company, and nothing else to guess a URI or name on", async () => {
    const list = async (who: Company, method: string) => (await reply(await mcpPost(await tokenFor(who), method))).result;
    const mine = (await list(a, "resources/list")).resources;
    expect(mine.map((r: { uri: string }) => r.uri)).toEqual(["ui://widgets/orders-table.html", "ui://widgets/sales-chart.html", "ui://widgets/order-form.html", "ui://widgets/task-status.html", "skill://monthly-sales-review/SKILL.md", "skill://company-playbook/SKILL.md"]);
    expect((await list(b, "resources/list")).resources).toEqual(mine);
    for (const { uri } of mine) {
      const body = await reply(await mcpPost(await tokenFor(a), "resources/read", { uri }));
      const text = body.result.contents[0].text;
      for (const me of [a, b, c]) for (const value of [me.secret, me.orgId, me.userId]) expect(text).not.toContain(value);
    }

    const prompts = await reply(await mcpPost(await tokenFor(a), "prompts/list"));
    expect(prompts.result?.prompts ?? []).toEqual([]);
    const read = await reply(await mcpPost(await tokenFor(a), "resources/read", { uri: `stockroom://org/${b.orgId}/orders/8000` }));
    expect(read.error).toBeDefined();
  });

  it("can't name another company in a tool argument", async () => {
    const seen = JSON.stringify(await call(a, "list_orders", { limit: 50, orgId: b.orgId, org_id: c.orgId }));
    expect(seen).toContain(a.secret);
    expect(seen).not.toContain(b.secret);
    expect(seen).not.toContain(c.secret);
  });
});

describe("below the tools", () => {
  it("a query with its WHERE clause removed still returns only the current company (row-level security)", async () => {
    for (const me of [a, c]) {
      const names = await inTenant(env, me.orgId, async (db) => (await db.query("SELECT name FROM customers")).rows.map((r) => r.name));
      expect(names).toContain(me.secret);
      expect(names.filter((n: string) => n.startsWith("Secret"))).toEqual([me.secret]);
      const settings = await inTenant(env, me.orgId, async (db) => (await db.query("SELECT org_id FROM company_settings")).rows);
      expect(settings).toEqual([{ org_id: me.orgId }]);
    }
  });

  it("an enterprise company's rows are not in the shared database at all, nor shared rows in its own", async () => {
    const count = (database: typeof asOwner, orgId: string) =>
      withClient(database, async (db) => (await db.query("SELECT count(*)::int AS n FROM customers WHERE org_id = $1", [orgId])).rows[0].n);
    expect(await count(asOwner, b.orgId)).toBe(0);
    expect(await count(asEnterpriseOwner, a.orgId)).toBe(0);
    expect(await count(asEnterpriseOwner, c.orgId)).toBe(0);
  });

  it("KV keys start with the company, so each company's cache holds only its own values", async () => {
    for (const me of [a, b, c]) await call(me, "get_company_settings");
    const keys = (await env.SETTINGS_CACHE.list()).keys.map((k) => k.name);
    for (const me of [a, b, c]) {
      expect(keys).toContain(`org:${me.orgId}:settings`);
      expect(await env.SETTINGS_CACHE.get(`org:${me.orgId}:settings`, "json")).toMatchObject({
        salesThreshold: 1000 + me.secret.split(" ")[1].charCodeAt(0),
      });
    }
    expect(keys.every((k) => /^org:[A-Za-z0-9_-]+:settings$/.test(k))).toBe(true);
  });
});

describe("membership", () => {
  it("refuses a validly signed token for a company the user doesn't belong to", async () => {
    for (const target of [b, c]) {
      expect((await mcpPost(await tokenFor({ userId: a.userId, orgId: target.orgId }), "tools/list")).status).toBe(403);
    }
  });

  it("refuses to make another company the session's active one, which is how a connection picks it", async () => {
    const signIn = await exports.default.fetch(`${BASE}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { origin: BASE, "content-type": "application/json", "cf-connecting-ip": "10.9.9.9" },
      body: JSON.stringify({ email: "tenancy-a@example.com", password: "a-long-test-password-1" }),
    });
    const cookie = signIn.headers.getSetCookie().map((part) => part.split(";")[0]).join("; ");
    const setActive = (organizationId: string) =>
      exports.default.fetch(`${BASE}/api/auth/organization/set-active`, {
        method: "POST",
        headers: { origin: BASE, cookie, "content-type": "application/json" },
        body: JSON.stringify({ organizationId }),
      });
    expect((await setActive(a.orgId)).status).toBe(200);
    expect((await setActive(b.orgId)).ok).toBe(false);
  });

  it("refuses a removed member's still-valid token, on both tiers", async () => {
    for (const [index, me] of [a, b].entries()) {
      const email = `tenancy-leaver${index}@example.com`;
      const person = await signUp(email);
      await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)")
        .bind(crypto.randomUUID(), me.orgId, person.userId, new Date().toISOString())
        .run();
      const token = await tokenFor({ userId: person.userId, orgId: me.orgId });
      expect((await mcpPost(token, "tools/list")).status).toBe(200);
      expect((await call(me, "remove_member", { email })).structuredContent.removedMember).toBe(true);
      expect((await mcpPost(token, "tools/list")).status).toBe(403);
    }
  });
});

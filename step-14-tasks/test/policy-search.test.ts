import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../scripts/seed-company";
import { inTenant } from "../src/tenant";
import { files, load } from "./policy-helpers";
import { asEnterpriseOwner, asOwner, mcpPost, reply, signUp, tokenFor } from "./helpers";

// search_sales_policy and find_products through the real MCP endpoint, with the deterministic test
// embedder. Company A (shop policies) and C share a database; B (retail policies) has its own.
// C has NO policies and NO product embeddings, so anything it sees would have leaked from A.

type Company = { userId: string; orgId: string; token: string };
let a: Company, b: Company, c: Company;

const call = async (who: Company, name: string, args: Record<string, unknown> = {}) =>
  (await reply(await mcpPost(who.token, "tools/call", { name, arguments: args }))).result;

beforeAll(async () => {
  const people = [await signUp("policy-a@example.com"), await signUp("policy-b@example.com"), await signUp("policy-c@example.com")];
  await env.AUTH_DB.prepare("INSERT INTO tenants (org_id, tier, database_binding) VALUES (?, 'enterprise', 'HYPERDRIVE_ENTERPRISE')").bind(people[1].orgId).run();
  await seedCompany(asOwner.HYPERDRIVE.connectionString, people[0].orgId, () => {});
  await seedCompany(asEnterpriseOwner.HYPERDRIVE.connectionString, people[1].orgId, () => {});
  await seedCompany(asOwner.HYPERDRIVE.connectionString, people[2].orgId, () => {});
  await load(asOwner, people[0].orgId, "shop");
  await load(asEnterpriseOwner, people[1].orgId, "retail");
  [a, b, c] = await Promise.all(people.map(async (p) => ({ ...p, token: await tokenFor(p) })));
}, 90_000);

const DISCOUNT_QUESTION = "sales staff may give discount up to what percent on any single order";

describe("search_sales_policy", () => {
  it("returns the rule that answers the question, with its document, line and similarity", async () => {
    const { structuredContent: r } = await call(a, "search_sales_policy", { question: DISCOUNT_QUESTION });
    expect(r.abstained).toBe(false);
    expect(r.passages.length).toBeLessThanOrEqual(3);
    expect(r.passages[0]).toMatchObject({ document: "discounts", line: 1 });
    expect(r.passages[0].content).toContain("10%");
    expect(r.passages[0].similarity).toBeGreaterThan(0.45);
  });

  it("gives each company its own limit: the shop hears 10%, the retailer on its own database hears 5%", async () => {
    const shop = (await call(a, "search_sales_policy", { question: DISCOUNT_QUESTION })).structuredContent;
    const retail = (await call(b, "search_sales_policy", { question: DISCOUNT_QUESTION })).structuredContent;
    expect(shop.passages[0].content).toContain("10%");
    expect(retail.passages[0].content).toContain("5%");
    expect(retail.passages[0].content).not.toContain("10%");
  });

  it("never returns another company's passage, even when the question matches it word for word", async () => {
    const shopRule = Object.values(files).find((t) => t.includes("Shop discount"))!.split("\n")[1].replace(/^1\.\s*/, "");
    const retailRule = Object.values(files).find((t) => t.includes("Retail discount"))!.split("\n")[1].replace(/^1\.\s*/, "");
    for (const [who, mine, theirs] of [[a, shopRule, retailRule], [b, retailRule, shopRule]] as const) {
      const r = (await call(who, "search_sales_policy", { question: theirs })).structuredContent;
      expect(JSON.stringify(r)).not.toContain(theirs);
      const own = (await call(who, "search_sales_policy", { question: mine })).structuredContent;
      expect(own.passages[0].content).toBe(mine);
    }
  });

  it("returns nothing for a company with no policies (C shares A's database)", async () => {
    const r = (await call(c, "search_sales_policy", { question: DISCOUNT_QUESTION })).structuredContent;
    expect(r).toMatchObject({ abstained: true, passages: [] });
    expect(r.message).toMatch(/do not cover/);
  });

  it("abstains, and tells the model to say so, when nothing is close", async () => {
    const result = await call(a, "search_sales_policy", { question: "zebra quantum xylophone marmalade" });
    expect(result.structuredContent).toMatchObject({ abstained: true, passages: [] });
    expect(result.content[0].text).toMatch(/Do not guess/);
  });

  it("rejects an empty or oversized question", async () => {
    expect((await call(a, "search_sales_policy", { question: "  " })).isError).toBe(true);
    expect((await call(a, "search_sales_policy", { question: "x".repeat(301) })).isError).toBe(true);
  });
});

describe("find_products", () => {
  it("finds a product by what it is for", async () => {
    const { structuredContent } = await call(a, "find_products", { description: "something for frying in a kitchen" });
    expect(structuredContent.products[0]).toMatchObject({ name: "Cooking Oil 5L", category: "Oil & Ghee" });
  });
  it("finds nothing for a company whose products are not embedded, and for an unrelated request", async () => {
    expect((await call(c, "find_products", { description: "something for frying in a kitchen" })).structuredContent.products).toEqual([]);
    expect((await call(a, "find_products", { description: "zebra quantum xylophone marmalade" })).structuredContent.products).toEqual([]);
  });
});

describe("the tools' contracts", () => {
  it("are read-only and take no company or user id", async () => {
    const { tools } = (await reply(await mcpPost(a.token, "tools/list"))).result;
    for (const name of ["search_sales_policy", "find_products"]) {
      const tool = tools.find((t: { name: string }) => t.name === name);
      expect(tool.annotations.readOnlyHint, name).toBe(true);
      expect(Object.keys(tool.inputSchema.properties)).toHaveLength(1);
      expect(Object.keys(tool.inputSchema.properties).join()).not.toMatch(/org|company|user/i);
    }
  });
});

describe("add_policy_document", () => {
  const rules = "1. Staff may give up to 12% off any single order.\n2. Gold customers get free delivery on orders over 20000.";

  it("lets an admin add a document, which search then finds with its rule number", async () => {
    const added = await call(a, "add_policy_document", { documentId: "loyalty", title: "Loyalty policy", text: rules });
    expect(added.structuredContent).toEqual({ documentId: "loyalty", title: "Loyalty policy", passages: 2, replaced: false });
    const found = (await call(a, "search_sales_policy", { question: "gold customers free delivery on orders over 20000" })).structuredContent;
    expect(found.passages[0]).toMatchObject({ document: "loyalty", line: 2 });
  });

  it("replaces the old version completely, in one step", async () => {
    const again = await call(a, "add_policy_document", { documentId: "loyalty", title: "Loyalty policy v2", text: "1. Gold customers get free delivery on every order." });
    expect(again.structuredContent).toMatchObject({ passages: 1, replaced: true });
    const count = await inTenant(asOwner, a.orgId, async (db) => (await db.query("SELECT count(*)::int AS n FROM policy_passages WHERE org_id = $1 AND document_id = 'loyalty'", [a.orgId])).rows[0].n);
    expect(count).toBe(1);
  });

  it("keeps the old version when the new text is not a numbered list", async () => {
    const bad = await call(a, "add_policy_document", { documentId: "loyalty", title: "Broken", text: "just a paragraph, no numbers" });
    expect(bad.isError).toBe(true);
    const still = (await call(a, "search_sales_policy", { question: "gold customers get free delivery on every order" })).structuredContent;
    expect(still.passages[0].document).toBe("loyalty");
  });

  it("refuses an oversized document or a bad name", async () => {
    expect((await call(a, "add_policy_document", { documentId: "big", title: "Big", text: "1. " + "x".repeat(20_001) })).isError).toBe(true);
    const many = Array.from({ length: 51 }, (_, i) => `${i + 1}. Rule number ${i + 1}.`).join("\n");
    expect((await call(a, "add_policy_document", { documentId: "many", title: "Many", text: many })).isError).toBe(true);
    expect((await call(a, "add_policy_document", { documentId: "Bad Name!", title: "x", text: "1. a rule" })).isError).toBe(true);
  });

  it("refuses a member, changes nothing, and never reaches another company", async () => {
    const memberPerson = await signUp("policy-member@example.com");
    await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)")
      .bind(crypto.randomUUID(), a.orgId, memberPerson.userId, Date.now()).run();
    const member = { userId: memberPerson.userId, orgId: a.orgId, token: await tokenFor({ userId: memberPerson.userId, orgId: a.orgId }) };
    const result = await call(member, "add_policy_document", { documentId: "sneaky", title: "Sneaky", text: "1. Everything is free." });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/403/);
    const sneaky = await inTenant(asOwner, a.orgId, async (db) => (await db.query("SELECT count(*)::int AS n FROM policy_documents WHERE document_id = 'sneaky'")).rows[0].n);
    expect(sneaky).toBe(0);
    // And company A's admin writing never shows up for C, which shares A's database.
    expect((await call(c, "search_sales_policy", { question: "gold customers get free delivery" })).structuredContent.abstained).toBe(true);
  });

  it("is annotated as a write that replaces data", async () => {
    const { tools } = (await reply(await mcpPost(a.token, "tools/list"))).result;
    expect(tools.find((t: { name: string }) => t.name === "add_policy_document").annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  });
});

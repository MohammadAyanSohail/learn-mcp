import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../scripts/seed-company";
import { withClient } from "../src/db";
import { databaseFor } from "../src/router";
import { asEnterpriseOwner, asOwner, mcpPost, reply, signUp, tokenFor } from "./helpers";

type Company = { userId: string; orgId: string };
let shop: Company; // shared tier
let retailer: Company; // enterprise tier, its own database

const count = (db: typeof asOwner, orgId: string) =>
  withClient(db, async (c) => (await c.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId])).rows[0].n as number);

const createOrder = async (who: Company) => {
  const args = { customer: "Lahore Mart", lines: [{ product: "Cooking Oil 5L", quantity: 1 }] };
  return (await reply(await mcpPost(await tokenFor(who), "tools/call", { name: "create_order", arguments: args }))).result;
};

beforeAll(async () => {
  shop = await signUp("router-shop@example.com");
  retailer = await signUp("router-retailer@example.com");
  await env.AUTH_DB.prepare("INSERT INTO tenants (org_id, tier, database_binding) VALUES (?, 'enterprise', 'HYPERDRIVE_ENTERPRISE')").bind(retailer.orgId).run();
  await seedCompany(asOwner.HYPERDRIVE.connectionString, shop.orgId, () => {});
  await seedCompany(asEnterpriseOwner.HYPERDRIVE.connectionString, retailer.orgId, () => {});
}, 60_000);

describe("the tenant router", () => {
  it("writes a shared company's order to the shared database only", async () => {
    const before = await count(asOwner, shop.orgId);
    expect((await createOrder(shop)).isError).toBeFalsy();
    expect(await count(asOwner, shop.orgId)).toBe(before + 1);
    expect(await count(asEnterpriseOwner, shop.orgId)).toBe(0);
  });

  it("writes an enterprise company's order to its own database only", async () => {
    const before = await count(asEnterpriseOwner, retailer.orgId);
    expect((await createOrder(retailer)).isError).toBeFalsy();
    expect(await count(asEnterpriseOwner, retailer.orgId)).toBe(before + 1);
    expect(await count(asOwner, retailer.orgId)).toBe(0);
  });

  it("refuses an unknown database instead of falling back to the shared one", () => {
    expect(() => databaseFor(env, { tier: "enterprise", databaseBinding: "HYPERDRIVE" })).toThrow();
    expect(() => databaseFor(env, { tier: "enterprise", databaseBinding: null })).toThrow();
  });
});

import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { envelopeOf, resolveTenant, tenantKey, tenantObjectName } from "../src/tenant";
import { mcpPost, reply, signUp, tokenFor } from "./helpers";

let alpha: { userId: string; orgId: string };
let beta: { userId: string; orgId: string };

beforeAll(async () => {
  alpha = await signUp("context-alpha@example.com");
  beta = await signUp("context-beta@example.com");
});

// Adds a second person to Alpha, so removing or demoting them leaves Alpha with its admin.
async function joinAlpha(email: string, role: "admin" | "member") {
  const person = await signUp(email);
  await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), alpha.orgId, person.userId, role, new Date().toISOString())
    .run();
  return { userId: person.userId, orgId: alpha.orgId };
}

const call = async (token: string, name: string, args: Record<string, unknown> = {}) =>
  (await reply(await mcpPost(token, "tools/call", { name, arguments: args }))).result;

describe("tenant context", () => {
  it("is shared tier unless the tenants table says otherwise", async () => {
    expect(await resolveTenant(env.AUTH_DB, alpha.userId, alpha.orgId)).toMatchObject({ role: "admin", tier: "shared", databaseBinding: null });
  });

  it("reads an enterprise company's tier and database", async () => {
    const big = await signUp("context-enterprise@example.com");
    await env.AUTH_DB.prepare("INSERT INTO tenants (org_id, tier, database_binding) VALUES (?, 'enterprise', 'HYPERDRIVE_ENTERPRISE')").bind(big.orgId).run();
    expect(await resolveTenant(env.AUTH_DB, big.userId, big.orgId)).toMatchObject({ tier: "enterprise", databaseBinding: "HYPERDRIVE_ENTERPRISE" });
  });

  it("is null for someone who is not a member", async () => {
    expect(await resolveTenant(env.AUTH_DB, alpha.userId, beta.orgId)).toBeNull();
  });

  it("refuses a removed member's still-valid token on the next call", async () => {
    const person = await joinAlpha("context-leaver@example.com", "member");
    const token = await tokenFor(person);
    expect((await mcpPost(token, "tools/list")).status).toBe(200);
    await env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ? AND organizationId = ?").bind(person.userId, alpha.orgId).run();
    expect((await mcpPost(token, "tools/list")).status).toBe(403);
  });

  it("refuses an admin tool to a demoted admin on the next call", async () => {
    const person = await joinAlpha("context-demoted@example.com", "admin");
    const token = await tokenFor(person);
    expect((await call(token, "list_company_members")).isError).toBeFalsy();
    await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?").bind(person.userId, alpha.orgId).run();
    const result = await call(token, "list_company_members");
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("403");
  });

  it("ignores a tool argument that names another company", async () => {
    const token = await tokenFor(alpha);
    const args = { orgId: beta.orgId, org_id: beta.orgId, userId: beta.userId };
    expect((await call(token, "whoami", args)).structuredContent).toMatchObject({ orgId: alpha.orgId, userId: alpha.userId });
    const members = (await call(token, "list_company_members", args)).structuredContent.members;
    expect(members.map((m: { email: string }) => m.email)).not.toContain("context-beta@example.com");
  });

  it("no tool accepts a company or user id as input", async () => {
    const { tools } = (await reply(await mcpPost(await tokenFor(alpha), "tools/list"))).result;
    const inputs = tools.flatMap((t: { inputSchema?: { properties?: object } }) => Object.keys(t.inputSchema?.properties ?? {}));
    expect(inputs.filter((name: string) => /org|user|company|tenant/i.test(name))).toEqual([]);
  });
});

describe("tenant-scoped names", () => {
  const tenant = { userId: "u1", orgId: "o1" };

  it("start with the company", () => {
    expect(tenantKey(tenant, "settings")).toBe("org:o1:settings");
    expect(tenantObjectName(tenant)).toBe("org:o1:user:u1");
  });

  it("refuse parts that could forge another name", () => {
    expect(() => tenantKey(tenant, "a:b")).toThrow();
    expect(() => tenantKey(tenant, "")).toThrow();
    expect(() => tenantKey({ orgId: "o1:settings" })).toThrow();
  });

  it("put the company, user and request in the envelope, and no role", () => {
    const full = { ...tenant, role: "admin", tier: "shared", databaseBinding: null, requestId: "r1" } as const;
    expect(envelopeOf(full)).toEqual({ orgId: "o1", userId: "u1", requestId: "r1" });
  });
});

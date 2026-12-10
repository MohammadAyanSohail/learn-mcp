import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { BASE, mcpPost, reply, RESOURCE, signUp, tokenFor } from "./helpers";

let ayesha: { userId: string; orgId: string };

beforeAll(async () => {
  ayesha = await signUp("auth-ayesha@example.com");
});

const whoami = (token: string | null) => mcpPost(token, "tools/call", { name: "whoami", arguments: {} });

describe("the gate on /mcp", () => {
  it("rejects a call with no token, and says where to sign in", async () => {
    const response = await whoami(null);
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("resource_metadata=");
    expect(await response.json()).toEqual({ error: "Request failed", reason: "Missing token" });
  });

  it("rejects a made-up token", async () => {
    const response = await whoami("not-a-real-token");
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("resource_metadata=");
  });

  it("rejects a token whose signature was tampered with", async () => {
    const [head, body] = (await tokenFor(ayesha)).split(".");
    const [, , otherSignature] = (await tokenFor(ayesha, { sub: "someone-else" })).split(".");
    expect((await whoami(`${head}.${body}.${otherSignature}`)).status).toBe(401);
  });

  it("rejects a token issued for another server (wrong audience)", async () => {
    expect((await whoami(await tokenFor(ayesha, { aud: "https://other.example.com/mcp" }))).status).toBe(401);
  });

  it("rejects a token from another issuer", async () => {
    expect((await whoami(await tokenFor(ayesha, { iss: "https://evil.example.com" }))).status).toBe(401);
  });

  it("rejects an expired token", async () => {
    const past = Math.floor(Date.now() / 1000) - 3600;
    expect((await whoami(await tokenFor(ayesha, { iat: past - 600, exp: past }))).status).toBe(401);
  });

  it("hands the user, company and role to the tool", async () => {
    const response = await whoami(await tokenFor(ayesha));
    expect(response.status).toBe(200);
    expect((await reply(response)).result.structuredContent).toEqual({ ...ayesha, role: "admin" });
  });

  it("refuses a company the user is not in, even with a signed token", async () => {
    const bilal = await signUp("auth-bilal@example.com");
    expect((await whoami(await tokenFor({ userId: ayesha.userId, orgId: bilal.orgId }))).status).toBe(403);
  });

  it("re-reads the role on every call, and refuses a removed member", async () => {
    const sara = await signUp("auth-sara@example.com");
    const token = await tokenFor(sara); // the same token for the whole test
    const role = async () => (await reply(await whoami(token))).result.structuredContent.role;
    expect(await role()).toBe("admin");

    await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE userId = ?").bind(sara.userId).run();
    expect(await role()).toBe("member"); // demoted: takes effect on the next call

    await env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ?").bind(sara.userId).run();
    const response = await whoami(token);
    expect(response.status).toBe(403); // removed: the token is still valid, the answer is no
  });
});

describe("discovery", () => {
  it("publishes protected-resource metadata that names /mcp and the authorization server", async () => {
    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const response = await exports.default.fetch(`${BASE}${path}`);
      expect(response.status).toBe(200);
      const doc = (await response.json()) as { resource: string; authorization_servers: string[] };
      expect(doc.resource).toBe(RESOURCE);
      expect(doc.authorization_servers[0]).toBe(`${BASE}/api/auth`);
    }
  });

  it("publishes authorization-server metadata that advertises client metadata documents", async () => {
    const response = await exports.default.fetch(`${BASE}/.well-known/oauth-authorization-server/api/auth`);
    expect(response.status).toBe(200);
    const doc = (await response.json()) as Record<string, unknown>;
    expect(doc.client_id_metadata_document_supported).toBe(true);
    expect(doc.code_challenge_methods_supported).toContain("S256");
  });
});

describe("sign-up", () => {
  it("gives a new user a personal company they administer", async () => {
    const row = await env.AUTH_DB.prepare(
      "SELECT m.role, s.activeOrganizationId = m.organizationId AS active FROM member m LEFT JOIN session s ON s.userId = m.userId WHERE m.userId = ?",
    )
      .bind(ayesha.userId)
      .first<{ role: string; active: number | null }>();
    expect(row).toEqual({ role: "admin", active: 1 });
  });
});

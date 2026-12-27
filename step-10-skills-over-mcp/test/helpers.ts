import { env, exports } from "cloudflare:workers";
import { authFor, ORG_CLAIM } from "../src/auth";

export const BASE = "http://localhost:8787";
export const RESOURCE = `${BASE}/mcp`;

const byte = () => Math.floor(Math.random() * 254) + 1;

// Sign up a real user through the Worker; the sign-up hook gives them their own company.
export async function signUp(email: string): Promise<{ userId: string; orgId: string }> {
  const response = await exports.default.fetch(`${BASE}/api/auth/sign-up/email`, {
    method: "POST",
    // A new address each time: the sign-up rate limit counts per address, and a test file signs up many people.
    headers: { origin: BASE, "content-type": "application/json", "cf-connecting-ip": `10.${byte()}.${byte()}.${byte()}` },
    body: JSON.stringify({ name: email.split("@")[0], email, password: "a-long-test-password-1" }),
  });
  if (!response.ok) throw new Error(`sign-up failed: ${await response.text()}`);
  const row = await env.AUTH_DB.prepare("SELECT m.userId, m.organizationId AS orgId FROM member m JOIN user u ON u.id = m.userId WHERE u.email = ?")
    .bind(email)
    .first<{ userId: string; orgId: string }>();
  return row!;
}

// A token signed with the server's real key, so we can vary one thing at a time.
export async function tokenFor(who: { userId: string; orgId: string }, overrides: Record<string, unknown> = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const { token } = await authFor(env).api.signJWT({
    body: {
      payload: {
        sub: who.userId,
        [ORG_CLAIM]: who.orgId,
        iss: `${BASE}/api/auth`,
        aud: RESOURCE,
        azp: "test-client",
        scope: "mcp:tools",
        iat: now,
        exp: now + 600,
        ...overrides,
      },
    },
  });
  return token;
}

// extraHeaders: the 2026-07-28 requests (test/skills.test.ts) must also name the version and method in headers.
export function mcpPost(token: string | null, method: string, params: Record<string, unknown> = {}, extraHeaders: Record<string, string> = {}): Promise<Response> {
  return exports.default.fetch(RESOURCE, {
    method: "POST",
    headers: {
      host: "localhost:8787", // real clients always send it; the MCP handler checks it
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...extraHeaders,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

export async function reply(response: Response): Promise<any> { // any: each MCP method returns a different shape
  const text = await response.text();
  const data = text.split("\n").find((line) => line.startsWith("data: "));
  return JSON.parse(data ? data.slice("data: ".length) : text);
}

// Two ways into this run's test database:
//   env.HYPERDRIVE  as app_connector, exactly like the deployed Worker: row-level security applies.
//   asOwner         as the owner, who has BYPASSRLS on Neon: for seeding, counting and the query
//                   check in tenant-matrix.test.ts, never for a tool.
export const asOwner = { HYPERDRIVE: { connectionString: (env as unknown as { TEST_OWNER_URL: string }).TEST_OWNER_URL } };
export const asEnterpriseOwner = { HYPERDRIVE: { connectionString: (env as unknown as { TEST_ENTERPRISE_OWNER_URL: string }).TEST_ENTERPRISE_OWNER_URL } };

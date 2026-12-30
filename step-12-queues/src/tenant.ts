import { env } from "cloudflare:workers";
import type { ServerContext } from "@modelcontextprotocol/server";
import type { Client } from "pg";
import { withClient } from "./db";
import { roleFrom, type Role } from "./identity";
import { databaseFor } from "./router";

// The tenant module: the one place that answers "which company is this request for, and what may
// this person do there?" (book lesson 18.10). protect.ts resolves it once per request from the
// verified token and the database; every handler reads that same answer with tenantOf(ctx).
// Nothing here ever comes from a tool argument.
//
//   token ─▶ resolveTenant (membership, role, tier) ─▶ tenantOf(ctx) ─▶ forTenant, tenantKey, ...

export type Tier = "shared" | "enterprise";

export type Tenant = {
  userId: string; // the token's "sub" claim
  orgId: string; // the company the user chose when they connected (a claim in the token)
  role: Role; // read from the member table on every request, never stored in the token
  tier: Tier; // read from the tenants table
  databaseBinding: string | null; // the company's own database, enterprise tier only
  requestId: string; // new for each request, to tie log lines and background work together
};

// Returns null if the user is not (or no longer) a member of the company. One query, so a removal
// or a demotion applies on the very next call.
export async function resolveTenant(db: D1Database, userId: string, orgId: string): Promise<Tenant | null> {
  const row = await db
    .prepare(
      `SELECT m.role, t.tier, t.database_binding AS databaseBinding
         FROM member m LEFT JOIN tenants t ON t.org_id = m.organizationId
        WHERE m.userId = ? AND m.organizationId = ?`,
    )
    .bind(userId, orgId)
    .first<{ role: string; tier: Tier | null; databaseBinding: string | null }>();
  if (!row) return null;
  return {
    userId,
    orgId,
    role: roleFrom(row.role),
    tier: row.tier ?? "shared",
    databaseBinding: row.databaseBinding,
    requestId: crypto.randomUUID(),
  };
}

// Which database a company uses, for work with no signed-in request behind it (the queue consumer).
// It says nothing about who may write: call resolveTenant for that.
export async function databaseOf(db: D1Database, orgId: string): Promise<Pick<Tenant, "tier" | "databaseBinding">> {
  const row = await db
    .prepare("SELECT tier, database_binding AS databaseBinding FROM tenants WHERE org_id = ?")
    .bind(orgId)
    .first<{ tier: Tier; databaseBinding: string | null }>();
  return { tier: row?.tier ?? "shared", databaseBinding: row?.databaseBinding ?? null };
}

// Tool, resource and prompt handlers call this with the context the SDK hands them.
export function tenantOf(ctx: ServerContext): Tenant {
  const tenant = ctx.http?.authInfo?.extra?.tenant as Tenant | undefined;
  // Cannot happen behind the gate. If it ever does, fail loudly rather than serve a stranger.
  if (!tenant) throw new Error("No verified tenant on this request.");
  return tenant;
}

// ---- Names that start with the company, so two companies can never share an entry. ----

// A ":" inside a part could make one name look like another company's, so it is refused.
function scopedName(parts: string[]): string {
  if (parts.some((part) => part === "" || part.includes(":"))) {
    throw new Error("A tenant-scoped name part must be non-empty and contain no ':'.");
  }
  return parts.join(":");
}

// For Workers KV keys and cache entries: org:<orgId>:settings
export function tenantKey(tenant: Pick<Tenant, "orgId">, ...parts: string[]): string {
  return scopedName(["org", tenant.orgId, ...parts]);
}

// For Durable Object names (step 11): one object per person per company.
export function tenantObjectName(tenant: Pick<Tenant, "orgId" | "userId">): string {
  return scopedName(["org", tenant.orgId, "user", tenant.userId]);
}

// Travels with every queue message, Workflow run, task and event (steps 12 to 15). It says who
// asked, not what they may do: the handler must call resolveTenant again before it acts.
export type TenantEnvelope = { orgId: string; userId: string; requestId: string };

export function envelopeOf({ orgId, userId, requestId }: Tenant): TenantEnvelope {
  return { orgId, userId, requestId };
}

// ---- The only way a tool reaches business data (book lessons 19.8 and 19.9). ----
//
// forTenant opens one transaction, tells Postgres which company it is for, runs the tool's queries
// and commits. Row-level security (migration 0007) then lets those queries see and write only that
// company's rows, even if a query forgot its own "WHERE org_id = $1".
//
// The company is passed to set_config as a parameter ($1), never pasted into SQL. The last argument,
// true, makes the setting last only until the end of this transaction: with Hyperdrive the same
// database connection serves other requests next, and they must not inherit this company.
export async function forTenant<T>(ctx: ServerContext, work: (client: Client, orgId: string) => Promise<T>): Promise<T> {
  const tenant = tenantOf(ctx);
  const { orgId } = tenant;
  return inTenant({ HYPERDRIVE: databaseFor(env, tenant) }, orgId, (client) => work(client, orgId));
}

// The same, for a company id that is already verified. Used by forTenant and by the tests.
export async function inTenant<T>(dbEnv: { HYPERDRIVE: { connectionString: string } }, orgId: string, work: (client: Client) => Promise<T>): Promise<T> {
  return withClient(dbEnv, async (client) => {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      // Everything the tool wrote in this transaction is undone: never half an order.
      await client.query("ROLLBACK");
      throw error;
    }
  });
}

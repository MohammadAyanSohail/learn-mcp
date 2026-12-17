import type { ServerContext } from "@modelcontextprotocol/server";

// Who is calling. Built once per request by the gate in protect.ts, from a verified token
// and a fresh database lookup. Nothing here ever comes from a tool argument.
export type Identity = {
  userId: string; // the token's "sub" claim
  orgId: string; // the company the user chose when they connected (a claim in the token)
  role: "admin" | "member"; // looked up in the member table on every request, never stored in the token
};

// Tool, resource and prompt handlers call this with the context the SDK hands them.
export function identityOf(ctx: ServerContext): Identity {
  const identity = ctx.http?.authInfo?.extra?.identity as Identity | undefined;
  // Cannot happen behind the gate. If it ever does, fail loudly rather than serve a stranger.
  if (!identity) throw new Error("No verified identity on this request.");
  return identity;
}

// The user's current role in a company, or null if they are not (or no longer) a member.
export async function currentRole(db: D1Database, userId: string, orgId: string): Promise<Identity["role"] | null> {
  const row = await db
    .prepare("SELECT role FROM member WHERE userId = ? AND organizationId = ?")
    .bind(userId, orgId)
    .first<{ role: string }>();
  if (!row) return null;
  // Better Auth can store several roles as "admin,member".
  const roles = row.role.split(",");
  return roles.includes("admin") || roles.includes("owner") ? "admin" : "member";
}

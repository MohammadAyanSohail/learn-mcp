// Membership, the one fact that says which company's data a person may touch. This file has no
// Worker-only imports, because auth.ts (which the auth table generator loads in Node) uses it.

export type Role = "admin" | "member";

// Better Auth can store several roles as "admin,member".
export function roleFrom(stored: string): Role {
  const roles = stored.split(",");
  return roles.includes("admin") || roles.includes("owner") ? "admin" : "member";
}

// The user's current role in a company, or null if they are not (or no longer) a member.
export async function currentRole(db: D1Database, userId: string, orgId: string): Promise<Role | null> {
  const row = await db
    .prepare("SELECT role FROM member WHERE userId = ? AND organizationId = ?")
    .bind(userId, orgId)
    .first<{ role: string }>();
  return row ? roleFrom(row.role) : null;
}

import { authFor } from "./auth";
import { roleFrom, type Role } from "./identity";
import type { Tenant } from "./tenant";

// Inviting, removing and accepting. The organization plugin's own endpoints expect a browser
// session, and an MCP call carries an OAuth token, so these write the plugin's tables through Better
// Auth's database adapter. That skips the plugin's permission checks: the CALLER must check that the
// tenant is an admin (the tools do). Every query here names the company.

const INVITATION_DAYS = 7;

type Member = { id: string; userId: string; role: string };
type Invitation = { id: string; organizationId: string; email: string; role: string | null; status: string; expiresAt: Date | string };

const adapterFor = async (env: Env) => (await authFor(env).$context).adapter;
const where = (conditions: Record<string, string>) => Object.entries(conditions).map(([field, value]) => ({ field, value }));

async function memberByEmail(env: Env, orgId: string, email: string): Promise<Member | null> {
  const adapter = await adapterFor(env);
  const user = await adapter.findOne<{ id: string }>({ model: "user", where: where({ email }) });
  return user ? adapter.findOne<Member>({ model: "member", where: where({ organizationId: orgId, userId: user.id }) }) : null;
}

export async function invite(env: Env, tenant: Tenant, email: string, role: Role): Promise<{ problem: string } | { expiresAt: string }> {
  if (await memberByEmail(env, tenant.orgId, email)) return { problem: `${email} is already a member of this company. Nothing was changed.` };
  const adapter = await adapterFor(env);
  // Inviting again replaces the earlier invitation, so only the latest role can be accepted.
  await adapter.deleteMany({ model: "invitation", where: where({ organizationId: tenant.orgId, email }) });
  const now = new Date();
  const expiresAt = new Date(now.getTime() + INVITATION_DAYS * 24 * 60 * 60 * 1000);
  await adapter.create({
    model: "invitation",
    data: { organizationId: tenant.orgId, email, role, status: "pending", expiresAt, createdAt: now, inviterId: tenant.userId },
  });
  return { expiresAt: expiresAt.toISOString() };
}

export async function remove(env: Env, tenant: Tenant, email: string): Promise<{ problem: string } | { removedMember: boolean; cancelledInvitations: number }> {
  const member = await memberByEmail(env, tenant.orgId, email);
  // Also the guarantee that a company never loses its last admin: the caller is an admin and stays.
  if (member?.userId === tenant.userId) return { problem: "You can't remove yourself. Ask another admin. Nothing was changed." };
  const adapter = await adapterFor(env);
  // Pending invitations go too, or the person could simply accept one and come back.
  const cancelledInvitations = await adapter.deleteMany({ model: "invitation", where: where({ organizationId: tenant.orgId, email, status: "pending" }) });
  if (member) await adapter.delete({ model: "member", where: where({ id: member.id }) });
  if (!member && !cancelledInvitations) return { problem: `${email} is not a member of this company and has no invitation. Nothing was changed.` };
  return { removedMember: Boolean(member), cancelledInvitations };
}

const stillOpen = (invitation: Invitation) => invitation.status === "pending" && new Date(invitation.expiresAt).getTime() > Date.now();

export async function invitationsFor(env: Env, email: string): Promise<{ id: string; company: string; role: Role }[]> {
  const adapter = await adapterFor(env);
  const found = await adapter.findMany<Invitation>({ model: "invitation", where: where({ email: email.toLowerCase(), status: "pending" }) });
  const open = [];
  for (const invitation of found.filter(stillOpen)) {
    const org = await adapter.findOne<{ name: string }>({ model: "organization", where: where({ id: invitation.organizationId }) });
    if (org) open.push({ id: invitation.id, company: org.name, role: roleFrom(invitation.role ?? "member") });
  }
  return open;
}

// Only a signed-in person whose verified email is the invited one may accept. The server sends no
// email, so "verified" is set by the operator (see TENANCY.md).
export async function accept(env: Env, user: { id: string; email: string; emailVerified: boolean }, invitationId: string): Promise<{ problem: string } | { accepted: true }> {
  if (!user.emailVerified) return { problem: "Your email address is not verified, so invitations can't be accepted yet." };
  const adapter = await adapterFor(env);
  const invitation = await adapter.findOne<Invitation>({ model: "invitation", where: where({ id: invitationId }) });
  // One answer for "not yours" and "doesn't exist", so invitation ids can't be probed.
  if (!invitation || invitation.email !== user.email.toLowerCase() || !stillOpen(invitation)) {
    return { problem: "There is no open invitation like that for your account." };
  }
  const membership = { organizationId: invitation.organizationId, userId: user.id };
  if (!(await adapter.findOne({ model: "member", where: where(membership) }))) {
    await adapter.create({ model: "member", data: { ...membership, role: roleFrom(invitation.role ?? "member"), createdAt: new Date() } });
  }
  await adapter.update({ model: "invitation", where: where({ id: invitation.id }), update: { status: "accepted" } });
  return { accepted: true };
}

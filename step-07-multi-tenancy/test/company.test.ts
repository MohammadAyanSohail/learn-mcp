import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { accept } from "../src/members";
import { BASE, mcpPost, reply, signUp, tokenFor } from "./helpers";

type Person = { userId: string; orgId: string };
let admin: Person;
let other: Person; // admin of a different company

const call = async (who: Person, name: string, args: Record<string, unknown> = {}) =>
  (await reply(await mcpPost(await tokenFor(who), "tools/call", { name, arguments: args }))).result;

// The operator's step on a real server: nothing sends a verification email.
const verify = (userId: string) => env.AUTH_DB.prepare("UPDATE user SET emailVerified = 1 WHERE id = ?").bind(userId).run();
const user = (userId: string, email: string) => ({ id: userId, email, emailVerified: true });
const invitationId = async (orgId: string, email: string) =>
  (await env.AUTH_DB.prepare("SELECT id FROM invitation WHERE organizationId = ? AND email = ?").bind(orgId, email).first<{ id: string }>())!.id;

beforeAll(async () => {
  admin = await signUp("company-admin@example.com");
  other = await signUp("company-other@example.com");
});

// Invites someone to the admin's company and accepts for them.
async function join(email: string): Promise<Person> {
  const person = await signUp(email);
  expect((await call(admin, "invite_member", { email })).isError).toBeFalsy();
  expect(await accept(env, user(person.userId, email), await invitationId(admin.orgId, email))).toEqual({ accepted: true });
  return { userId: person.userId, orgId: admin.orgId };
}

describe("company settings", () => {
  it("start at the defaults and change only the fields given", async () => {
    expect((await call(admin, "get_company_settings")).structuredContent).toEqual({ currency: "PKR", fiscalYearStartMonth: 7, salesThreshold: 100_000 });
    await call(admin, "update_company_settings", { currency: "USD" });
    await call(admin, "update_company_settings", { salesThreshold: 250.5 });
    expect((await call(admin, "get_company_settings")).structuredContent).toEqual({ currency: "USD", fiscalYearStartMonth: 7, salesThreshold: 250.5 });
  });

  it("are cached under the company's key, and one company never sees another's", async () => {
    await call(admin, "get_company_settings");
    expect(await env.SETTINGS_CACHE.get(`org:${admin.orgId}:settings`, "json")).toMatchObject({ currency: "USD" });
    expect((await call(other, "get_company_settings")).structuredContent.currency).toBe("PKR");
    await call(admin, "update_company_settings", { fiscalYearStartMonth: 1 });
    expect(await env.SETTINGS_CACHE.get(`org:${admin.orgId}:settings`)).toBeNull();
  });

  it("can't be changed, nor people invited or removed, by a member", async () => {
    const member = await join("company-member@example.com");
    for (const [name, args] of [
      ["update_company_settings", { currency: "EUR" }],
      ["invite_member", { email: "x@example.com" }],
      ["remove_member", { email: "company-admin@example.com" }],
    ] as const) {
      const result = await call(member, name, args);
      expect(result.content[0].text, name).toContain("403");
    }
    expect((await call(member, "get_company_settings")).structuredContent.currency).toBe("USD");
  });
});

describe("members", () => {
  it("lists both companies for someone in two, marking this connection's", async () => {
    const member = await join("company-two@example.com");
    const companies = (await call(member, "list_my_companies")).structuredContent.companies;
    expect(companies).toHaveLength(2);
    expect(companies.filter((c: { current: boolean }) => c.current)).toMatchObject([{ role: "member" }]);
  });

  it("removes access on the next call", async () => {
    const member = await join("company-leaver@example.com");
    const token = await tokenFor(member);
    expect((await mcpPost(token, "tools/list")).status).toBe(200);
    expect((await call(admin, "remove_member", { email: "company-leaver@example.com" })).structuredContent.removedMember).toBe(true);
    expect((await mcpPost(token, "tools/list")).status).toBe(403);
  });

  it("can't remove someone from another company, or yourself", async () => {
    expect((await call(admin, "remove_member", { email: "company-other@example.com" })).isError).toBe(true);
    expect((await call(admin, "remove_member", { email: "company-admin@example.com" })).isError).toBe(true);
    expect((await call(other, "whoami")).structuredContent.orgId).toBe(other.orgId);
  });

  it("accepts only for the invited, verified address, and not after it is cancelled", async () => {
    const email = "company-invited@example.com";
    const invited = await signUp(email);
    await call(admin, "invite_member", { email });
    const id = await invitationId(admin.orgId, email);
    expect(await accept(env, user(other.userId, "company-other@example.com"), id)).toHaveProperty("problem");
    expect(await accept(env, { ...user(invited.userId, email), emailVerified: false }, id)).toHaveProperty("problem");
    await call(admin, "remove_member", { email });
    expect(await accept(env, user(invited.userId, email), id)).toHaveProperty("problem");
  });

  it("accepts through the signed-in page", async () => {
    const email = "company-page@example.com";
    const signup = await exports.default.fetch(`${BASE}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { origin: BASE, "content-type": "application/json", "cf-connecting-ip": "203.0.113.7" },
      body: JSON.stringify({ name: "page", email, password: "a-long-test-password-1" }),
    });
    const cookie = signup.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const { user: created } = await signup.json<{ user: { id: string } }>();
    await call(admin, "invite_member", { email });
    const open = () => exports.default.fetch(`${BASE}/invitations`, { headers: { cookie } });
    expect((await open()).status).toBe(403); // not verified yet
    await verify(created.id);
    expect(await (await open()).text()).toContain("Accept");
    const post = (origin: string) =>
      exports.default.fetch(`${BASE}/invitations`, {
        method: "POST",
        headers: { cookie, origin, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ invitationId: id }),
      });
    const id = await invitationId(admin.orgId, email);
    expect((await post("https://evil.example")).status).toBe(403);
    expect((await post(BASE)).status).toBe(200);
  });
});

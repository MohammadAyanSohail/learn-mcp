import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { mcpPost, reply, signUp, tokenFor } from "./helpers";

// One company must never see another company's people. Prompt 6 adds the same checks for the sales tools.

type Who = { userId: string; orgId: string };

async function addMember(who: Who, orgId: string, role: "admin" | "member") {
  await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), orgId, who.userId, role, new Date().toISOString())
    .run();
}

async function call(token: string, name: string, args: Record<string, unknown> = {}) {
  return (await reply(await mcpPost(token, "tools/call", { name, arguments: args }))).result;
}

let alice: Who; // admin of her own company
let aliceToken: string;
let colleagueToken: string; // a member of Alice's company
let outsiderToken: string; // another company altogether

beforeAll(async () => {
  alice = await signUp("iso-alice@example.com");
  const colleague = await signUp("iso-colleague@example.com");
  await addMember(colleague, alice.orgId, "member");
  aliceToken = await tokenFor(alice);
  colleagueToken = await tokenFor({ userId: colleague.userId, orgId: alice.orgId });
  outsiderToken = await tokenFor(await signUp("iso-outsider@example.com"));
});

describe("list_company_members", () => {
  it("shows an admin the people in their own company only", async () => {
    const result = await call(aliceToken, "list_company_members");
    expect(result.structuredContent.members.map((m: { email: string }) => m.email).sort()).toEqual([
      "iso-alice@example.com",
      "iso-colleague@example.com",
    ]);
  });

  it("never shows another company's people", async () => {
    const result = await call(outsiderToken, "list_company_members");
    expect(result.structuredContent.members.map((m: { email: string }) => m.email)).toEqual(["iso-outsider@example.com"]);
  });

  it("refuses a member with a clear 403 and no data", async () => {
    const result = await call(colleagueToken, "list_company_members");
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("403");
    expect(JSON.stringify(result)).not.toContain("@example.com");
  });

  it("refuses a demoted admin, then a removed one, on their next call", async () => {
    const boss = await signUp("iso-boss@example.com");
    const token = await tokenFor(boss); // the same token throughout
    expect((await call(token, "list_company_members")).isError).toBeFalsy();

    await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE userId = ?").bind(boss.userId).run();
    expect((await call(token, "list_company_members")).isError).toBe(true);

    await env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ?").bind(boss.userId).run();
    expect((await mcpPost(token, "tools/call", { name: "whoami", arguments: {} })).status).toBe(403);
  });
});

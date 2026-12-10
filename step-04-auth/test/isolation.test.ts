import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { mcpPost, reply, signUp, tokenFor } from "./helpers";

// One user must never see or change another user's notes, whether they share a company or not.

type Who = { userId: string; orgId: string };

async function addMember(who: Who, orgId: string, role: "admin" | "member") {
  await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), orgId, who.userId, role, new Date().toISOString())
    .run();
}

async function call(token: string, name: string, args: Record<string, unknown> = {}) {
  return (await reply(await mcpPost(token, "tools/call", { name, arguments: args }))).result;
}
const rpc = async (token: string, method: string, params: Record<string, unknown> = {}) => reply(await mcpPost(token, method, params));

let alice: Who; // admin of her own company
let aliceToken: string;
let colleagueToken: string; // a member of Alice's company
let outsiderToken: string; // another company altogether
let noteId: string; // Alice's private note

beforeAll(async () => {
  alice = await signUp("iso-alice@example.com");
  const colleague = await signUp("iso-colleague@example.com");
  await addMember(colleague, alice.orgId, "member");
  aliceToken = await tokenFor(alice);
  colleagueToken = await tokenFor({ userId: colleague.userId, orgId: alice.orgId });
  outsiderToken = await tokenFor(await signUp("iso-outsider@example.com"));
  noteId = (await call(aliceToken, "create_note", { title: "Alice only", body: "secret margin is 12%" })).structuredContent.note.id;
});

describe("notes are private", () => {
  it("stores the note under the company and user", async () => {
    expect(await env.NOTES.get(`org:${alice.orgId}:user:${alice.userId}:note:${noteId}`)).toContain("secret margin");
  });

  for (const [label, token] of [
    ["a colleague in the same company", () => colleagueToken],
    ["someone in another company", () => outsiderToken],
  ] as const) {
    it(`cannot be read, listed or deleted by ${label}`, async () => {
      const read = await call(token(), "get_note", { id: noteId });
      expect(read.isError).toBe(true);
      expect(JSON.stringify(read)).not.toContain("secret margin");

      expect((await call(token(), "list_notes")).structuredContent.notes).toEqual([]);
      expect((await rpc(token(), "resources/list")).result.resources).toEqual([]);

      const resource = await rpc(token(), "resources/read", { uri: `note://${noteId}` });
      expect(resource.error?.message).toContain("No note");
      expect(JSON.stringify(resource)).not.toContain("secret margin");

      expect((await call(token(), "delete_note", { id: noteId })).isError).toBe(true);
      expect((await call(aliceToken, "get_note", { id: noteId })).structuredContent.note.title).toBe("Alice only");
    });
  }

  it("keeps one user's notes separate between their two companies", async () => {
    const other = await signUp("iso-second-company@example.com");
    await addMember(alice, other.orgId, "member");
    const elsewhere = await tokenFor({ userId: alice.userId, orgId: other.orgId });
    expect((await call(elsewhere, "list_notes")).structuredContent.notes).toEqual([]);
    expect((await call(elsewhere, "get_note", { id: noteId })).isError).toBe(true);
  });
});

describe("list_company_members", () => {
  it("shows an admin the people in their own company only", async () => {
    const result = await call(aliceToken, "list_company_members");
    expect(result.structuredContent.members.map((m: { email: string }) => m.email).sort()).toEqual([
      "iso-alice@example.com",
      "iso-colleague@example.com",
    ]);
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
    expect((await mcpPost(token, "tools/call", { name: "list_notes", arguments: {} })).status).toBe(403);
  });
});

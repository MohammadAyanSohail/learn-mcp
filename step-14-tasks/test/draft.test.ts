import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../scripts/seed-company";
import { withClient } from "../src/db";
import { userStateFor } from "../src/user-state-client";
import { DRAFT_TTL_MS, WRITE_LIMIT, type Draft } from "../src/user-state";
import { asOwner, mcpPost, reply, signUp, tokenFor } from "./helpers";

// Draft orders and the write limit. Each test signs up its own user where state matters, because
// tests that share a user share one Durable Object.

async function call(token: string, name: string, args: Record<string, unknown> = {}) {
  return (await reply(await mcpPost(token, "tools/call", { name, arguments: args }))).result;
}

const orderCount = (orgId: string) =>
  withClient(asOwner, async (c) => (await c.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId])).rows[0].n as number);

let seller: { userId: string; orgId: string };
let token: string;

beforeAll(async () => {
  seller = await signUp("draft-seller@example.com");
  await seedCompany(asOwner.HYPERDRIVE.connectionString, seller.orgId, () => {});
  token = await tokenFor(seller);
});

describe("draft order", () => {
  it("is built over several calls, submitted once, then emptied", async () => {
    const before = await orderCount(seller.orgId);
    await call(token, "add_to_draft", { customer: "Lahore Mart", lines: [{ product: "Black Tea 950g", quantity: 2 }] });
    await call(token, "add_to_draft", { lines: [{ product: "black tea 950g", quantity: 1 }, { product: "Cooking Oil 5L", quantity: 1 }] });
    expect((await call(token, "view_draft")).structuredContent).toEqual({
      customer: "Lahore Mart",
      lines: [
        { product: "Black Tea 950g", quantity: 3 },
        { product: "Cooking Oil 5L", quantity: 1 },
      ],
    });
    expect(await orderCount(seller.orgId)).toBe(before); // nothing is ordered yet

    const result = await call(token, "submit_draft");
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent.lines).toHaveLength(2);
    expect(await orderCount(seller.orgId)).toBe(before + 1);
    expect((await call(token, "view_draft")).structuredContent.lines).toEqual([]);
    expect((await call(token, "submit_draft")).isError).toBe(true);
  });

  it("keeps the draft when the order is refused, so it can be corrected", async () => {
    await call(token, "add_to_draft", { customer: "Lahore Mart", lines: [{ product: "Flying Carpet", quantity: 1 }] });
    const refused = await call(token, "submit_draft");
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("Flying Carpet");
    expect((await call(token, "view_draft")).structuredContent.lines).toHaveLength(1);
    // Not left locked: it can still be changed and deleted.
    expect((await call(token, "add_to_draft", { lines: [{ product: "Cooking Oil 5L", quantity: 1 }] })).isError).toBeFalsy();
    expect((await call(token, "clear_draft")).structuredContent).toEqual({ cleared: true });
  });

  it("does not create a second order if the draft was saved but never cleared", async () => {
    await call(token, "add_to_draft", { customer: "Lahore Mart", lines: [{ product: "Cooking Oil 5L", quantity: 1 }] });
    // As if an earlier submit saved the order and then lost its connection: the draft stays locked.
    const draft = (await userStateFor(seller).beginSubmit())!;
    await call(token, "create_order", { customer: "Lahore Mart", lines: draft.lines, clientRequestId: draft.draftId });
    const saved = await orderCount(seller.orgId);

    expect((await call(token, "add_to_draft", { lines: [{ product: "Black Tea 950g", quantity: 1 }] })).isError).toBe(true);
    const retry = await call(token, "submit_draft");
    expect(retry.structuredContent.replayed).toBe(true);
    expect(await orderCount(seller.orgId)).toBe(saved);
    expect((await call(token, "view_draft")).structuredContent.lines).toEqual([]);
  });
});

describe("alarm", () => {
  it("is set for a day after the last change, and clears the draft then", async () => {
    const who = { orgId: "org-alarm", userId: "user-1" };
    const stub = userStateFor(who);
    await stub.addToDraft("Lahore Mart", [{ product: "Cooking Oil 5L", quantity: 1 }]);

    await runInDurableObject(stub, async (_instance, state) => {
      const draft = state.storage.kv.get<Draft>("draft")!;
      expect(await state.storage.getAlarm()).toBe(draft.touchedAt + DRAFT_TTL_MS);
      // Pretend a day has passed.
      state.storage.kv.put("draft", { ...draft, touchedAt: draft.touchedAt - DRAFT_TTL_MS - 1 });
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await runInDurableObject(stub, (_instance, state) => expect(state.storage.kv.get("draft")).toBeUndefined());
  });
});

describe("write limit", () => {
  it(`lets exactly ${WRITE_LIMIT} of 30 truly simultaneous calls through`, async () => {
    const stub = userStateFor({ orgId: "org-limit", userId: "user-1" });
    const results = await Promise.all(Array.from({ length: 30 }, () => stub.takeWriteSlot()));
    expect(results.filter((r) => r.allowed)).toHaveLength(WRITE_LIMIT);
    const refused = results.find((r) => !r.allowed)!;
    expect(refused).toMatchObject({ allowed: false });
    if (!refused.allowed) expect(refused.retryAfterSeconds).toBeGreaterThan(0);
  });

  it("stops every write tool with a message that says when to retry, and still allows reads", async () => {
    const busy = await signUp("draft-busy@example.com");
    const busyToken = await tokenFor(busy);
    const stub = userStateFor(busy);
    for (let i = 0; i < WRITE_LIMIT; i++) await stub.takeWriteSlot();

    const writes: [string, Record<string, unknown>][] = [
      ["add_to_draft", { lines: [{ product: "x", quantity: 1 }] }],
      ["clear_draft", {}],
      ["submit_draft", {}],
      ["create_order", { customer: "x", lines: [{ product: "x", quantity: 1 }] }],
      ["add_policy_document", { documentId: "d", title: "t", text: "1. rule" }],
      ["update_company_settings", { currency: "PKR" }],
      ["update_company_playbook", { monthlySalesTarget: 1 }],
      ["invite_member", { email: "a@example.com" }],
      ["bulk_import_orders", { csv: "x" }],
      ["start_sales_report", { year: 2026 }],
      ["generate_sales_report", { fromYear: 2026 }],
      ["approve_report", { reportId: "00000000-0000-4000-8000-000000000000" }],
      ["remove_member", { email: "a@example.com" }],
    ];
    for (const [name, args] of writes) {
      const result = await call(busyToken, name, args);
      expect(result.isError, name).toBe(true);
      expect(result.content[0].text, name).toMatch(/RATE_LIMITED.*Wait \d+ second/);
    }
    expect((await call(busyToken, "view_draft")).isError).toBeFalsy();
  });

  it("covers every tool that is not read-only", async () => {
    const { tools } = (await reply(await mcpPost(token, "tools/list"))).result;
    const writeTools = tools.filter((t: { annotations?: { readOnlyHint?: boolean } }) => !t.annotations?.readOnlyHint).map((t: { name: string }) => t.name);
    expect(writeTools.sort()).toEqual(
      ["add_policy_document", "add_to_draft", "approve_report", "bulk_import_orders", "clear_draft", "create_order", "generate_sales_report", "invite_member", "remove_member", "start_sales_report", "submit_draft", "update_company_playbook", "update_company_settings"],
    );
  });
});

describe("tenant isolation", () => {
  it("gives the same user ID in two companies two separate objects", async () => {
    const inA = userStateFor({ orgId: "org-a", userId: "same-user" });
    const inB = userStateFor({ orgId: "org-b", userId: "same-user" });
    expect(inA.id.toString()).not.toBe(inB.id.toString());
    await inA.addToDraft("Lahore Mart", [{ product: "Cooking Oil 5L", quantity: 1 }]);
    for (let i = 0; i < WRITE_LIMIT; i++) await inA.takeWriteSlot();
    expect(await inB.viewDraft()).toBeNull();
    expect((await inB.takeWriteSlot()).allowed).toBe(true);
  });

  it("another company's user never sees the draft, and can't ask for it", async () => {
    await call(token, "add_to_draft", { customer: "Lahore Mart", lines: [{ product: "Cooking Oil 5L", quantity: 1 }] });
    const other = await tokenFor(await signUp("draft-other@example.com"));
    expect((await call(other, "view_draft", { userId: seller.userId, orgId: seller.orgId })).structuredContent?.lines ?? []).toEqual([]);
    expect((await call(other, "submit_draft")).isError).toBe(true);
  });
});

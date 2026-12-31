import { introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { seedCompany } from "../scripts/seed-company";
import { addUp, monthRange } from "../src/reports";
import { asOwner, mcpPost, reply, signUp, tokenFor } from "./helpers";

type Who = { userId: string; orgId: string };

const workflow = () => env.SALES_REPORT as unknown as Workflow;

async function call(who: Who, name: string, args: Record<string, unknown> = {}) {
  return (await reply(await mcpPost(await tokenFor(who), "tools/call", { name, arguments: args }))).result;
}

const statusOf = async (who: Who, reportId: string) => (await call(who, "get_report_status", { reportId })).structuredContent;

async function reaches(who: Who, reportId: string, status: string) {
  return vi.waitFor(
    async () => {
      const result = await statusOf(who, reportId);
      expect(result.status).toBe(status);
      return result;
    },
    { timeout: 45_000, interval: 500 },
  );
}

async function company(name: string): Promise<Who> {
  const who = await signUp(`report-${name}@example.com`);
  await seedCompany(asOwner.HYPERDRIVE.connectionString, who.orgId, () => {});
  return who;
}

// A second person in an existing company, with the role given.
async function join(orgId: string, name: string, role: "admin" | "member"): Promise<Who> {
  const who = await signUp(`report-${name}@example.com`);
  await env.AUTH_DB.prepare("UPDATE member SET organizationId = ?, role = ? WHERE userId = ?").bind(orgId, role, who.userId).run();
  return { userId: who.userId, orgId };
}

async function start(who: Who): Promise<string> {
  const result = await call(who, "start_sales_report", { year: 2026 });
  return result.structuredContent.reportId;
}

let shop: Who;
let other: Who;

beforeAll(async () => {
  shop = await company("shop");
  other = await company("other");
}, 60_000);

describe("adding up", () => {
  it("knows the last day of each month, and merges the months", () => {
    expect(monthRange(2024, 2)).toEqual({ from: "2024-02-01", to: "2024-02-29" });
    expect(monthRange(2026, 12)).toEqual({ from: "2026-12-01", to: "2026-12-31" });
    const month = (m: string, revenue: number) => ({ month: m, orders: 1, revenue, products: [{ name: "Tea", revenue }], customers: [] });
    expect(addUp([month("2026-01", 1.1), month("2026-02", 2.2)])).toMatchObject({ orders: 2, revenue: 3.3, products: [{ name: "Tea", revenue: 3.3 }] });
  });
});

describe("the report Workflow", () => {
  it("answers at once, waits for approval, then publishes", async () => {
    const reportId = await start(shop);
    const waiting = await reaches(shop, reportId, "awaiting_approval");
    expect(waiting.finished).toBe(false);
    expect(waiting.summary.orders).toBeGreaterThan(0); // an admin sees it before approving

    const approved = await call(shop, "approve_report", { reportId });
    expect(approved.isError).toBeFalsy();
    const done = await reaches(shop, reportId, "published");
    expect(done).toMatchObject({ finished: true, reason: null });
    expect(done.summary.revenue).toBeGreaterThan(0);
  }, 60_000);

  it("retries a step that fails once", async () => {
    await using introspector = await introspectWorkflow(workflow());
    await introspector.modifyAll(async (m) => {
      await m.disableRetryDelays();
      await m.mockStepError({ name: "month-03" }, new Error("Neon hiccup"), 1);
    });
    const reportId = await start(shop);
    await reaches(shop, reportId, "awaiting_approval");
  }, 60_000);

  it("expires, and is never published, when nobody approves", async () => {
    await using introspector = await introspectWorkflow(workflow());
    await introspector.modifyAll(async (m) => {
      await m.forceEventTimeout({ name: "wait-for-approval" });
    });
    const reportId = await start(shop);
    const expired = await reaches(shop, reportId, "expired");
    expect(expired).toMatchObject({ finished: true, summary: null });
    expect((await call(shop, "approve_report", { reportId })).isError).toBe(true);
  }, 60_000);
});

describe("authority at run time", () => {
  // The event is sent directly, standing for an approval given while the person was still an admin.
  const approveAs = async (reportId: string, approverId: string) =>
    (await workflow().get(reportId)).sendEvent({ type: "report-approval", payload: { approverId } });

  it("does not publish if the approver is demoted between approval and publish", async () => {
    const approver = await join(shop.orgId, "approver", "admin");
    const reportId = await start(shop);
    await reaches(shop, reportId, "awaiting_approval");
    await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE userId = ?").bind(approver.userId).run();
    await approveAs(reportId, approver.userId);
    const refused = await reaches(shop, reportId, "refused");
    expect(refused.reason).toContain("no longer a company admin");
    expect(refused.summary).toBeNull();
  }, 60_000);

  it("does not publish if the starter was removed", async () => {
    const starter = await join(shop.orgId, "starter", "member");
    const reportId = await start(starter);
    await reaches(shop, reportId, "awaiting_approval");
    await env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ?").bind(starter.userId).run();
    await approveAs(reportId, shop.userId);
    const refused = await reaches(shop, reportId, "refused");
    expect(refused.reason).toContain("no longer a member");
  }, 60_000);

  it("lets a member start and follow a report, but not approve it or see it early", async () => {
    const member = await join(shop.orgId, "member", "member");
    const reportId = await start(member);
    const waiting = await reaches(member, reportId, "awaiting_approval");
    expect(waiting.summary).toBeNull();
    const result = await call(member, "approve_report", { reportId });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("403");
  }, 60_000);
});

describe("tenant isolation", () => {
  it("another company can't read or approve a run", async () => {
    const reportId = await start(shop);
    await reaches(shop, reportId, "awaiting_approval");
    for (const name of ["get_report_status", "approve_report"]) {
      const result = await call(other, name, { reportId });
      expect(result.isError, name).toBe(true);
      expect(result.content[0].text, name).toContain("no report with that ID");
    }
    expect((await statusOf(shop, reportId)).status).toBe("awaiting_approval");
  }, 60_000);
});

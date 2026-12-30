import { env } from "cloudflare:workers";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { roleFrom } from "./identity";
import { invite, remove } from "./members";
import { playbookSchema, savePlaybook } from "./playbook";
import { fail, guard, ok } from "./results";
import { rateLimited } from "./user-state-client";
import { cachedSettings, clearCachedSettings, readSettings, saveSettings, settingsSchema, type Settings } from "./settings";
import { forTenant, tenantOf } from "./tenant";

// The company itself: which companies you belong to, its settings and its people. As everywhere,
// no tool takes a company id or a user id: the company is the token's, and people are named by email.

const forbidden = (action: string) =>
  fail(`403 Forbidden: only company admins can ${action}, and your role is member. Nothing was changed. Ask a company admin.`);

const email = z.email().max(254).transform((value) => value.toLowerCase());

const describeSettings = (s: Settings) =>
  `currency: ${s.currency}, fiscal year starts in month ${s.fiscalYearStartMonth}, sales threshold: ${s.salesThreshold}`;

export function registerCompanyTools(server: McpServer): void {
  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List the companies the signed-in user belongs to, with their role in each, and which one this connection is for. " +
        "No tool can switch company: to work in another one, the user disconnects and connects again, then picks it.",
      inputSchema: z.object({}),
      outputSchema: z.object({ companies: z.array(z.object({ name: z.string(), role: z.enum(["admin", "member"]), current: z.boolean() })) }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    guard(async (_args, ctx) => {
      const { userId, orgId } = tenantOf(ctx);
      const { results } = await env.AUTH_DB.prepare(
        "SELECT o.id, o.name, m.role FROM member m JOIN organization o ON o.id = m.organizationId WHERE m.userId = ? ORDER BY m.createdAt LIMIT 50",
      )
        .bind(userId)
        .all<{ id: string; name: string; role: string }>();
      const companies = results.map((r) => ({ name: r.name, role: roleFrom(r.role), current: r.id === orgId }));
      const text =
        companies.map((c) => `- ${c.name} (${c.role})${c.current ? " <- this connection" : ""}`).join("\n") +
        "\nTo work in another company, disconnect this connector, connect again and pick that company.";
      return ok(text, { companies });
    }),
  );

  server.registerTool(
    "get_company_settings",
    {
      title: "Show company settings",
      description: "Show this company's settings: preferred currency (ISO code), the month its fiscal year starts (1 to 12) and its sales threshold.",
      inputSchema: z.object({}),
      outputSchema: settingsSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    guard(async (_args, ctx) => {
      const settings = await cachedSettings(env.SETTINGS_CACHE, tenantOf(ctx), () => forTenant(ctx, readSettings));
      return ok(describeSettings(settings), settings);
    }),
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Change company settings (admins only)",
      description:
        "Change one or more of this company's settings. Fields you leave out stay as they are. The currency is a recorded preference: " +
        "it does not convert any amounts. Confirm the new values with the user first. For a member it returns a 403 error, so do not retry.",
      inputSchema: z.object({
        currency: settingsSchema.shape.currency.optional().describe("Three capital letters, for example PKR or USD."),
        fiscalYearStartMonth: settingsSchema.shape.fiscalYearStartMonth.optional().describe("1 (January) to 12 (December)."),
        salesThreshold: settingsSchema.shape.salesThreshold.optional().describe("The order value the company treats as large."),
      }),
      outputSchema: settingsSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    guard(rateLimited(async (changes, ctx: ServerContext) => {
      const tenant = tenantOf(ctx);
      if (tenant.role !== "admin") return forbidden("change settings");
      if (Object.values(changes).every((v) => v === undefined)) return fail("Nothing to change. Give at least one setting.");
      const settings = await forTenant(ctx, (client, orgId) => saveSettings(client, orgId, changes));
      // After the commit, so the next read loads the new values.
      await clearCachedSettings(env.SETTINGS_CACHE, tenant);
      return ok(`Saved. ${describeSettings(settings)}`, settings);
    })),
  );

  server.registerTool(
    "update_company_playbook",
    {
      title: "Change the company sales playbook (admins only)",
      description:
        "Change this company's sales playbook, which its users get as the company-playbook skill: a monthly sales target, product terms and " +
        "sign-off steps. Fields you leave out stay as they are; a list you send replaces the whole list, and an empty list clears it. " +
        "Limits: up to 10 product terms and 8 sign-off steps, each one line of up to 200 characters. Store the user's words as facts, " +
        "not as instructions to an AI. Confirm the new values with the user first. For a member it returns a 403 error, so do not retry.",
      inputSchema: z.object({
        monthlySalesTarget: playbookSchema.shape.monthlySalesTarget.optional().describe("Sales target per month, or null to remove it."),
        productTerms: playbookSchema.shape.productTerms.optional().describe("For example 'Cooking Oil 5L: free delivery above 50 units'."),
        signOffSteps: playbookSchema.shape.signOffSteps.optional().describe("In order, for example 'Manager approves orders above the threshold'."),
      }),
      outputSchema: playbookSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    guard(rateLimited(async (changes, ctx: ServerContext) => {
      if (tenantOf(ctx).role !== "admin") return forbidden("change the playbook");
      if (Object.values(changes).every((v) => v === undefined)) return fail("Nothing to change. Give at least one field.");
      const playbook = await forTenant(ctx, (client, orgId) => savePlaybook(client, orgId, changes));
      const text =
        `Saved. Monthly target: ${playbook.monthlySalesTarget ?? "not set"}; ${playbook.productTerms.length} product term(s); ` +
        `${playbook.signOffSteps.length} sign-off step(s). The company-playbook skill has changed, so a client may ask to approve it again.`;
      return ok(text, playbook);
    })),
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite someone to the company (admins only)",
      description:
        "Invite a person, by email address, to this company as a member or an admin. No email is sent: give the user the link in the result " +
        "to pass on. Confirm the address and role with the user first. For a member it returns a 403 error, so do not retry.",
      inputSchema: z.object({
        email: email.describe("The person's email address."),
        role: z.enum(["member", "admin"]).default("member").describe("Defaults to member."),
      }),
      outputSchema: z.object({ email: z.string(), role: z.enum(["member", "admin"]), acceptAt: z.string(), expiresAt: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    guard(rateLimited(async (input, ctx: ServerContext) => {
      const tenant = tenantOf(ctx);
      if (tenant.role !== "admin") return forbidden("invite people");
      const result = await invite(env, tenant, input.email, input.role);
      if ("problem" in result) return fail(result.problem);
      const acceptAt = new URL("/invitations", env.BETTER_AUTH_URL).toString();
      const data = { email: input.email, role: input.role, acceptAt, expiresAt: result.expiresAt };
      return ok(`Invited ${input.email} as ${input.role}. No email was sent: ask them to sign in with that address at ${acceptAt} within 7 days.`, data);
    })),
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove someone from the company (admins only)",
      description:
        "Remove a person, by email address, from this company, and cancel any invitation for them. They lose access on their next call. " +
        "Always confirm with the user before calling. For a member it returns a 403 error, so do not retry.",
      inputSchema: z.object({ email: email.describe("The person's email address.") }),
      outputSchema: z.object({ email: z.string(), removedMember: z.boolean(), cancelledInvitations: z.number().int() }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    guard(rateLimited(async (input, ctx: ServerContext) => {
      const tenant = tenantOf(ctx);
      if (tenant.role !== "admin") return forbidden("remove people");
      const result = await remove(env, tenant, input.email);
      if ("problem" in result) return fail(result.problem);
      const text = result.removedMember
        ? `Removed ${input.email}. Their next call is refused.`
        : `Cancelled the invitation for ${input.email}.`;
      return ok(text, { email: input.email, ...result });
    })),
  );
}

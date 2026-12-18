import { env } from "cloudflare:workers";
import { McpServer, type ServerContext } from "@modelcontextprotocol/server";
import { identityOf } from "./identity";
import { z } from "zod";

// Business data (sales) lives in Neon Postgres, reached through db.ts, never in a variable in this file.
// Cloudflare may run many copies of this Worker, each with its own private memory, so the database is
// the one place every copy can read. D1 (env.AUTH_DB) still holds sign-in data only.

// A tool result with a short text summary plus machine-readable data.
function ok(text: string, data: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text }], structuredContent: data };
}

// A tool error the model can read and act on, instead of a thrown exception.
function fail(text: string) {
  return { content: [{ type: "text" as const, text }], isError: true };
}

// Wraps a tool handler so an unexpected failure (for example Neon being briefly unreachable)
// becomes a readable tool error instead of a crash. Like a Python try/except around each tool.
function guard<A, R>(
  handler: (args: A, ctx: ServerContext) => Promise<R>,
): (args: A, ctx: ServerContext) => Promise<R | ReturnType<typeof fail>> {
  return async (args, ctx) => {
    try {
      return await handler(args, ctx);
    } catch (error) {
      console.error("tool failed", error); // for our own logs; the model gets the safe message below
      return fail("The database had a temporary problem and nothing was changed. Try the same call again in a moment.");
    }
  };
}

// A factory: every call builds a brand-new server, so nothing from one
// request can leak into another.
export function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-05", version: "1.0.0" });

  server.registerTool(
    "whoami",
    {
      title: "Show who is signed in",
      description: "Return the signed-in user's id, the company this connection is for, and the user's current role (admin or member).",
      outputSchema: z.object({ userId: z.string(), orgId: z.string(), role: z.enum(["admin", "member"]) }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    // No inputs on purpose: identity comes from the verified token, never from the model.
    async (ctx) => {
      const { userId, orgId, role } = identityOf(ctx);
      return ok(`User ${userId} in company ${orgId}, role: ${role}.`, { userId, orgId, role });
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List company members (admins only)",
      description:
        "List the people in the signed-in user's company with their name, email and role. " +
        "Only company admins may use this; for a member it returns a 403 error, so do not retry.",
      outputSchema: z.object({
        members: z.array(z.object({ name: z.string(), email: z.string(), role: z.string() })),
        truncated: z.boolean().describe("True if the company has more than 100 members and only the first 100 are shown."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    // No inputs: the company is the caller's own, so there is no way to ask about another one.
    async (ctx) => {
      const { orgId, role } = identityOf(ctx);
      // The check lives here, in the handler. Hiding a tool from a list would not stop a direct call.
      // The role was read from D1 for this very request, so a demotion applies immediately.
      if (role !== "admin") {
        return fail(
          "403 Forbidden: only company admins can list members, and your role is member. " +
            "Nothing was changed. Ask a company admin for the list.",
        );
      }
      const { results } = await env.AUTH_DB.prepare(
        "SELECT u.name, u.email, m.role FROM member m JOIN user u ON u.id = m.userId WHERE m.organizationId = ? ORDER BY m.createdAt LIMIT 101",
      )
        .bind(orgId)
        .all<{ name: string; email: string; role: string }>();
      const members = results.slice(0, 100);
      const truncated = results.length > 100;
      return ok(
        `${members.length} member(s)${truncated ? " (more not shown)" : ""}:\n` +
          members.map((m) => `- ${m.name} <${m.email}> (${m.role})`).join("\n"),
        { members, truncated },
      );
    },
  );

  // The read-only sales tools (describe_schema, answer_business_question, compare_designs) come next.

  return server;
}

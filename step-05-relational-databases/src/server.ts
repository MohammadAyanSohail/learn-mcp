import { env } from "cloudflare:workers";
import { McpServer, type ServerContext } from "@modelcontextprotocol/server";
import { withClient } from "./db";
import { identityOf } from "./identity";
import { answer, compare, COMPARISON_NAMES, COMPARISONS, describeSchema, QUESTION_NAMES, QUESTIONS, type Row } from "./sales";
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

// Rows as short lines for the text part of a result (the full rows are in structuredContent).
// At most 30 lines, so a long answer does not flood the model's context.
function formatRows(rows: Row[]): string {
  const shown = rows.slice(0, 30).map((r) => "- " + Object.entries(r).map(([k, v]) => `${k}: ${v}`).join(", "));
  return shown.join("\n") + (rows.length > 30 ? `\n(${rows.length - 30} more rows in the structured result)` : "");
}

const rowSchema = z.record(z.string(), z.union([z.string(), z.number(), z.null()]));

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

  // ---- Sales tools: read-only, and always about the signed-in user's own company. ----
  // None of them takes SQL, a table name or a company id. The model picks a named question; the
  // company comes from the verified token (identityOf), and every query filters on it.

  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describe Stockroom's sales database: its tables (categories, products, customers, orders, order_items), " +
        "each table's columns and types, primary keys, foreign keys and unique constraints, and how many rows your company has in each. " +
        "Use this to explain how the data is organised or how the tables relate. It returns no sales figures: for those, use answer_business_question.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        tables: z.array(
          z.object({
            table: z.string(),
            rowsInYourCompany: z.number().int(),
            columns: z.array(z.object({ name: z.string(), type: z.string(), nullable: z.boolean() })),
            primaryKey: z.array(z.string()),
            foreignKeys: z.array(z.object({ columns: z.array(z.string()), references: z.string() })),
            unique: z.array(z.array(z.string())),
          }),
        ),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    guard(async (_args, ctx) => {
      const { orgId } = identityOf(ctx);
      const tables = await withClient(env, (client) => describeSchema(client, orgId));
      const text = tables
        .map(
          (t) =>
            `${t.table} (${t.rowsInYourCompany} rows): ${t.columns.map((c) => c.name).join(", ")}\n` +
            `  primary key (${t.primaryKey.join(", ")})` +
            t.foreignKeys.map((f) => `; (${f.columns.join(", ")}) -> ${f.references}`).join(""),
        )
        .join("\n");
      return ok(text, { tables });
    }),
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answer one of ten fixed questions about your company's sales, using the normalized sales tables. " +
        "Pick the question that matches what the user asked:\n" +
        QUESTION_NAMES.map((q) => `- ${q}: ${QUESTIONS[q].describe}`).join("\n") +
        "\nIf none of these fits, say so rather than picking the nearest one. Amounts are in Pakistani rupees (Rs).",
      inputSchema: z.object({
        question: z.enum(QUESTION_NAMES).describe("Which question to answer."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(20)
          .default(5)
          .describe("How many rows for top_products, top_customers and largest_orders, 1 to 20. Defaults to 5. Ignored by the others."),
      }),
      outputSchema: z.object({ question: z.enum(QUESTION_NAMES), rows: z.array(rowSchema) }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    guard(async ({ question, limit }, ctx) => {
      const { orgId } = identityOf(ctx);
      const rows = await withClient(env, (client) => answer(client, orgId, question, limit));
      const text = rows.length
        ? `${question} (${rows.length} row${rows.length === 1 ? "" : "s"}):\n${formatRows(rows)}`
        : `${question}: no sales data for your company yet.`;
      return ok(text, { question, rows });
    }),
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare the spreadsheet with the normalized tables",
      description:
        "Ask the same question of Stockroom's old flat spreadsheet (staging.flat_sales) and of the normalized tables, " +
        "and show where the answers differ and which anomaly causes it. Use this to explain why the data was normalized, " +
        "or why the spreadsheet gave a wrong or inconsistent answer (for example a customer with two cities). Comparisons:\n" +
        COMPARISON_NAMES.map((c) => `- ${c}: ${COMPARISONS[c].describe}`).join("\n"),
      inputSchema: z.object({ comparison: z.enum(COMPARISON_NAMES).describe("Which question to ask of both designs.") }),
      outputSchema: z.object({
        comparison: z.enum(COMPARISON_NAMES),
        flat: z.array(rowSchema),
        normalized: z.array(rowSchema),
        onlyInFlat: z.array(rowSchema).describe("Rows the spreadsheet gives that the normalized tables do not."),
        onlyInNormalized: z.array(rowSchema).describe("Rows the normalized tables give that the spreadsheet does not."),
        anomaly: z.string().describe("Which design problem explains the difference."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    guard(async ({ comparison }, ctx) => {
      const { orgId } = identityOf(ctx);
      const result = await withClient(env, (client) => compare(client, orgId, comparison));
      const differ = result.onlyInFlat.length + result.onlyInNormalized.length > 0;
      const text =
        `${comparison}: ${differ ? "the designs differ." : "both designs agree."}\n` +
        (result.onlyInFlat.length ? `Only in the spreadsheet:\n${formatRows(result.onlyInFlat)}\n` : "") +
        (result.onlyInNormalized.length ? `Only in the normalized tables:\n${formatRows(result.onlyInNormalized)}\n` : "") +
        `Why: ${result.anomaly}`;
      return ok(text, { comparison, ...result });
    }),
  );

  return server;
}

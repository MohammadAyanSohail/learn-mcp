import { env } from "cloudflare:workers";
import { McpServer, type ServerContext } from "@modelcontextprotocol/server";
import { identityOf } from "./identity";
import { forTenant } from "./tenant";
import {
  answer,
  compare,
  COMPARISON_NAMES,
  COMPARISONS,
  decodeCursor,
  describeSchema,
  encodeCursor,
  GROUPING_NAMES,
  listOrders,
  planOrder,
  QUESTION_NAMES,
  QUESTIONS,
  summarize,
  writeOrder,
  type Row,
} from "./sales";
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
      // Log the error code only (for example 23505 or 42501), never the message: a Postgres message
      // can quote row values ("Key (org_id, order_id)=(...)"), and logs must not hold business rows.
      const code = (error as { code?: unknown }).code;
      console.error("tool failed", { code: typeof code === "string" ? code : "unknown", name: (error as Error).name });
      return fail("The database had a temporary problem and nothing was changed. Try the same call again in a moment.");
    }
  };
}

// Rows as short lines for the text part of a result (the full rows are in structuredContent).
// At most 30 lines, so a long answer does not flood the model's context.
// A tool with its own row limit passes that limit, so its text never leaves out a row it returned.
function formatRows(rows: Row[], max = 30): string {
  const shown = rows.slice(0, max).map((r) => "- " + Object.entries(r).map(([k, v]) => `${k}: ${v}`).join(", "));
  return shown.join("\n") + (rows.length > max ? `\n(${rows.length - max} more rows in the structured result)` : "");
}

const rowSchema = z.record(z.string(), z.union([z.string(), z.number(), z.null()]));

// Shared input fields. A real calendar date, so "2026-02-30" is refused before any query runs.
const dateField = z.iso.date().optional();
// Trimmed, 1 to 100 characters: enough for any name, too short to smuggle in a large payload.
const nameFilter = z.string().trim().min(1).max(100).optional();

// A factory: every call builds a brand-new server, so nothing from one
// request can leak into another.
export function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-06", version: "1.0.0" });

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
      const tables = await forTenant(ctx, (client, orgId) => describeSchema(client, orgId));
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
      const rows = await forTenant(ctx, (client, orgId) => answer(client, orgId, question, limit));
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
      const result = await forTenant(ctx, (client, orgId) => compare(client, orgId, comparison));
      const differ = result.onlyInFlat.length + result.onlyInNormalized.length > 0;
      const text =
        `${comparison}: ${differ ? "the designs differ." : "both designs agree."}\n` +
        (result.onlyInFlat.length ? `Only in the spreadsheet:\n${formatRows(result.onlyInFlat)}\n` : "") +
        (result.onlyInNormalized.length ? `Only in the normalized tables:\n${formatRows(result.onlyInNormalized)}\n` : "") +
        `Why: ${result.anomaly}`;
      return ok(text, { comparison, ...result });
    }),
  );

  // ---- Paginated list and summary tools (step 6). Still read-only and still only the caller's
  // company: neither takes a company id, and every query filters on the orgId from the token. ----

  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "List your company's orders, newest first, with order number, date, customer, city, number of lines and total (Rs). " +
        "Optional filters: a date range (from, to), part of a customer's name, part of a product's name (orders that include it). " +
        "Returns at most `limit` orders. If nextCursor is not null there are more: call again with the same filters and that cursor " +
        "to get the next page. Only fetch more pages if the user needs them. For totals by month, product or customer use get_sales_summary instead.",
      inputSchema: z.object({
        from: dateField.describe("Earliest order date to include, YYYY-MM-DD. Leave out for no lower limit."),
        to: dateField.describe("Latest order date to include, YYYY-MM-DD. Leave out for no upper limit."),
        customer: nameFilter.describe("Only orders whose customer name contains this text (any case), for example \"lahore\"."),
        product: nameFilter.describe("Only orders with at least one line whose product name contains this text (any case)."),
        limit: z.number().int().min(1).max(50).default(20).describe("How many orders per page, 1 to 50. Defaults to 20."),
        cursor: z.string().max(200).optional().describe("nextCursor from the previous page, unchanged. Leave out for the first page."),
      }),
      outputSchema: z.object({
        orders: z.array(
          z.object({
            orderNumber: z.string(),
            orderDate: z.string(),
            customer: z.string(),
            city: z.string(),
            lines: z.number().int(),
            total: z.number(),
          }),
        ),
        nextCursor: z.string().nullable().describe("Pass this back to get the next page; null when this is the last page."),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    guard(async ({ from, to, customer, product, limit, cursor }, ctx) => {
      const filters = { from, to, customer, product };
      if (from && to && from > to) return fail(`"from" (${from}) is after "to" (${to}). Swap them or fix one, then try again.`);
      let after = null;
      if (cursor !== undefined) {
        const decoded = await decodeCursor(cursor, filters);
        if ("problem" in decoded) {
          return fail(
            decoded.problem === "filters_changed"
              ? "This cursor belongs to a list with different filters. Start again without a cursor, using the filters you want now."
              : "This cursor is not valid. Pass nextCursor back exactly as you received it, or start again without a cursor.",
          );
        }
        after = decoded;
      }
      const { orders, more } = await forTenant(ctx, (client, orgId) => listOrders(client, orgId, filters, after, limit));
      const last = orders.at(-1);
      const nextCursor = more && last ? await encodeCursor({ orderDate: last.orderDate, orderId: last.orderId }, filters) : null;
      // orderId is our internal key: it only goes into the cursor, not to the model.
      const shown = orders.map(({ orderId: _orderId, ...order }) => order);
      // Some clients show the model only this text, not the structured result. So the text must be
      // enough to page with: every order on the page (at most 50), and the cursor itself.
      const text = shown.length
        ? `${shown.length} order(s)${nextCursor ? ", more available" : ", no more"}:\n` +
          shown.map((o) => `- ${o.orderNumber} ${o.orderDate} ${o.customer} (${o.city}): ${o.lines} line(s), Rs ${o.total}`).join("\n") +
          (nextCursor ? `\nFor the next page, call list_orders again with the same filters and cursor: ${nextCursor}` : "")
        : "No orders match these filters.";
      return ok(text, { orders: shown, nextCursor });
    }),
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Summarize sales",
      description:
        "Total your company's sales (Rs) grouped by month (oldest first), by product or by customer (largest revenue first), " +
        "optionally within a date range. Returns up to `limit` groups plus totals for the whole range, and truncated=true when " +
        "more groups exist than were returned. Use this for totals and rankings; use list_orders to see individual orders.",
      inputSchema: z.object({
        groupBy: z.enum(GROUPING_NAMES).describe("month, product or customer."),
        from: dateField.describe("Earliest order date to include, YYYY-MM-DD. Leave out for no lower limit."),
        to: dateField.describe("Latest order date to include, YYYY-MM-DD. Leave out for no upper limit."),
        limit: z.number().int().min(1).max(50).default(12).describe("How many groups to return, 1 to 50. Defaults to 12."),
      }),
      outputSchema: z.object({
        groupBy: z.enum(GROUPING_NAMES),
        groups: z.array(rowSchema),
        totals: z.object({ orders: z.number().int(), revenue: z.number() }).describe("For the whole date range, across all groups."),
        truncated: z.boolean().describe("True if there are more groups than were returned."),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    guard(async ({ groupBy, from, to, limit }, ctx) => {
      if (from && to && from > to) return fail(`"from" (${from}) is after "to" (${to}). Swap them or fix one, then try again.`);
      const result = await forTenant(ctx, (client, orgId) => summarize(client, orgId, groupBy, { from, to }, limit));
      const text =
        `Sales by ${groupBy}${from || to ? ` from ${from ?? "the start"} to ${to ?? "the latest order"}` : ""}: ` +
        `${result.totals.orders} orders, Rs ${result.totals.revenue} in total.\n` +
        (result.groups.length ? formatRows(result.groups, 50) : "No sales in this range.") +
        (result.truncated ? `\nTruncated: only ${result.groups.length} ${groupBy} groups are shown and more exist. The totals above cover all of them. Raise limit (up to 50) or narrow the dates to see the rest.` : "");
      return ok(text, { groupBy, ...result });
    }),
  );

  // ---- The first write tool. It adds rows but never changes or removes existing ones, so it is
  // not destructive; it is not idempotent either (two calls make two orders) unless the caller
  // sends the same clientRequestId, which turns a retry into "return the first order". ----

  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Create a new sales order for one of your company's customers, with one or more products and quantities. " +
        "Each line is charged at the product's current list price. The order and all its lines are saved together, or not at all. " +
        "Confirm the customer, products and quantities with the user before calling. " +
        "Send a new random UUID as clientRequestId and reuse it only if you retry this same order: a retry then returns the " +
        "first order instead of creating a second one. Use exact customer and product names (list_orders or get_sales_summary show them); " +
        "if a name is wrong the error lists the valid ones.",
      inputSchema: z.object({
        customer: z.string().trim().min(1).max(100).describe("The customer's exact name or email, for example \"Lahore Mart\"."),
        lines: z
          .array(
            z.object({
              product: z.string().trim().min(1).max(100).describe("The product's exact name, for example \"Cooking Oil 5L\"."),
              quantity: z.number().int().min(1).max(1000).describe("Units of this product, 1 to 1000."),
            }),
          )
          .min(1)
          .max(20)
          .describe("1 to 20 lines, each product at most once."),
        orderDate: z.iso.date().optional().describe("The order date, YYYY-MM-DD, not in the future. Leave out for today."),
        clientRequestId: z.uuid().optional().describe("A random UUID for this order, reused only when retrying the same order."),
      }),
      outputSchema: z.object({
        orderNumber: z.string(),
        orderDate: z.string(),
        customer: z.string(),
        city: z.string(),
        lines: z.array(z.object({ product: z.string(), quantity: z.number().int(), unitPrice: z.number(), lineTotal: z.number() })),
        total: z.number(),
        replayed: z.boolean().describe("True if this was a retry and the order already existed: nothing new was created."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    guard(async (input, ctx) => {
      const products = input.lines.map((l) => l.product.toLowerCase());
      if (new Set(products).size !== products.length) {
        return fail("The same product appears on more than one line. Nothing was created. Put each product on one line with the total quantity.");
      }
      if (input.orderDate && input.orderDate > new Date().toISOString().slice(0, 10)) {
        return fail(`The order date ${input.orderDate} is in the future. Nothing was created. Use today's date or leave orderDate out.`);
      }
      const result = await forTenant(ctx, async (client, orgId) => {
        const plan = await planOrder(client, orgId, input);
        return "problem" in plan ? plan : await writeOrder(client, orgId, plan);
      });
      if ("problem" in result) return fail(result.problem);
      const text =
        (result.replayed ? `Order ${result.orderNumber} already existed (same clientRequestId); nothing new was created.\n` : `Created order ${result.orderNumber}.\n`) +
        `${result.orderDate}, ${result.customer} (${result.city}):\n` +
        result.lines.map((l) => `- ${l.quantity} x ${l.product} at Rs ${l.unitPrice} = Rs ${l.lineTotal}`).join("\n") +
        `\nTotal: Rs ${result.total}`;
      return ok(text, result);
    }),
  );

  return server;
}

import { env } from "cloudflare:workers";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/server";
import { registerCompanyTools } from "./company-tools";
import { embed } from "./embed";
import { replaceDocument, searchPassages, searchProducts } from "./policy";
import { splitRules } from "./passages";
import { fail, guard, ok } from "./results";
import { skills } from "./skills";
import { forTenant, tenantOf } from "./tenant";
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
  orderFormChoices,
  planOrder,
  QUESTION_NAMES,
  QUESTIONS,
  summarize,
  writeOrder,
  type Row,
} from "./sales";
import { z } from "zod";
import { registerWidgets, WIDGETS } from "./widgets";

// Business data (sales) lives in Neon Postgres, reached through db.ts, never in a variable in this file.
// Cloudflare may run many copies of this Worker, each with its own private memory, so the database is
// the one place every copy can read. D1 (env.AUTH_DB) still holds sign-in data only.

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
  const server = new McpServer({ name: "learn-mcp-step-10", version: "1.0.0" }, { extensions: [skills] });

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
      const { userId, orgId, role } = tenantOf(ctx);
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
      const { orgId, role } = tenantOf(ctx);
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
  // company comes from the verified token (tenantOf), and every query filters on it.

  // ---- Search by meaning: read-only, the signed-in company only. ----
  // The question is embedded first (a Workers AI call that needs no company data), then searched inside
  // the tenant transaction. Neither tool takes a company id: row-level security does the scoping.

  server.registerTool(
    "search_sales_policy",
    {
      title: "Search the company's sales policies",
      description:
        "Search your company's own sales policies (discounts, returns, credit terms) by meaning and return up to three matching rules, " +
        "each with its document, rule number (line) and similarity from 0 to 1. " +
        "Use it for any question about what staff or customers are allowed to do, such as discount limits, return windows or credit terms. " +
        "Answer ONLY from the returned rules and cite each one you use as document and line, for example 'discounts, rule 2'. " +
        "If abstained is true, no rule is close enough: tell the user the policies do not cover it, and do not guess or use general knowledge.",
      inputSchema: z.object({
        question: z.string().trim().min(3).max(300).describe("The question in plain words, for example 'Can I give a new customer 15% off?'."),
      }),
      outputSchema: z.object({
        abstained: z.boolean().describe("True when no rule was similar enough to answer the question."),
        message: z.string(),
        passages: z.array(z.object({ document: z.string(), title: z.string(), line: z.number().int(), content: z.string(), similarity: z.number() })),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    guard(async ({ question }, ctx) => {
      const [vector] = await embed([question]);
      const passages = await forTenant(ctx, (client, orgId) => searchPassages(client, orgId, vector));
      if (passages.length === 0) {
        const message = "No policy rule is close enough to this question. Tell the user your company's policies do not cover it. Do not guess.";
        return ok(message, { abstained: true, message, passages: [] });
      }
      const text = passages.map((p) => `- [${p.document}, rule ${p.line}] (similarity ${p.similarity}) ${p.content}`).join("\n");
      return ok(`${passages.length} matching rule(s). Cite the document and rule number:\n${text}`, { abstained: false, message: "Answer only from these rules and cite them.", passages });
    }),
  );

  server.registerTool(
    "add_policy_document",
    {
      title: "Add or replace a policy document (admins only)",
      description:
        "Add a sales policy document to your company, or replace the existing one with the same documentId. " +
        "The text must be a numbered list of rules, one per line ('1. First rule.', '2. Second rule.'); each rule becomes one searchable passage. " +
        "Replacing removes the old version completely, so send the whole document. " +
        "Only company admins may use this; for a member it returns a 403 error, so do not retry. " +
        "Maximum 50 rules and 20,000 characters.",
      inputSchema: z.object({
        documentId: z.string().regex(/^[a-z0-9-]{1,60}$/, "Use lowercase letters, digits and dashes, for example 'discounts'.").describe("A short name, such as 'discounts' or 'returns'. Reusing a name replaces that document."),
        title: z.string().trim().min(1).max(100).describe("A readable title, such as 'Discount policy'."),
        text: z.string().min(1).max(20_000).describe("The rules as a numbered list, one rule per line."),
      }),
      outputSchema: z.object({ documentId: z.string(), title: z.string(), passages: z.number().int(), replaced: z.boolean() }),
      // Not read-only. Replacing deletes the previous version, so it is flagged destructive (and still idempotent: the same call twice gives the same result).
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    guard(async ({ documentId, title, text }, ctx) => {
      // The role was read from the database for this very request, so a demotion applies at once.
      if (tenantOf(ctx).role !== "admin") {
        return fail("403 Forbidden: only company admins can add policy documents, and your role is member. Nothing was changed. Ask a company admin.");
      }
      let passages;
      try {
        passages = splitRules(text);
      } catch (error) {
        return fail(`${(error as Error).message} Nothing was changed. Send the rules as a numbered list, one per line.`);
      }
      if (passages.length > 50) return fail(`The document has ${passages.length} rules; the limit is 50. Nothing was changed. Split it into several documents.`);
      // Embed first: if the AI call fails, the old version is still in place.
      const vectors = await embed(passages.map((p) => p.content));
      const { replaced } = await forTenant(ctx, (client, orgId) => replaceDocument(client, orgId, documentId, title, passages, vectors));
      return ok(`${replaced ? "Replaced" : "Added"} '${documentId}' with ${passages.length} searchable rule(s).`, { documentId, title, passages: passages.length, replaced });
    }),
  );

  server.registerTool(
    "find_products",
    {
      title: "Find products by description",
      description:
        "Find your company's products by what they are for, searching their descriptions by meaning, for example 'something for frying' or 'a drink for a wedding'. " +
        "Returns up to five products with name, category, price and similarity. " +
        "Cite the product names you recommend. If the list is empty, say no product matches; do not invent one. " +
        "To look up sales figures, use answer_business_question instead.",
      inputSchema: z.object({
        description: z.string().trim().min(3).max(300).describe("What the user is looking for, in plain words."),
      }),
      outputSchema: z.object({
        products: z.array(z.object({ productId: z.number().int(), name: z.string(), category: z.string(), description: z.string(), listPrice: z.number(), similarity: z.number() })),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    guard(async ({ description }, ctx) => {
      const [vector] = await embed([description]);
      const products = await forTenant(ctx, (client, orgId) => searchProducts(client, orgId, vector));
      const text = products.length
        ? `${products.length} product(s):\n` + products.map((p) => `- ${p.name} (${p.category}, Rs ${p.listPrice}) similarity ${p.similarity}: ${p.description}`).join("\n")
        : "No product description is close enough to this. Tell the user no product matches.";
      return ok(text, { products });
    }),
  );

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

  // ---- Tools with a screen (step 9). _meta.ui.resourceUri says which widget draws the result. The
  // text answer stays complete, for a client that shows no screens. ----

  registerAppTool(
    server,
    "list_orders",
    {
      title: "List orders",
      description:
        "Show an ORDERS TABLE on screen: use it when the user wants to see or look through individual orders. " +
        "Lists your company's orders, newest first, with order number, date, customer, city, number of lines and total (Rs). " +
        "Optional filters: a date range (from, to), part of a customer's name, part of a product's name (orders that include it). " +
        "Returns at most `limit` orders. If nextCursor is not null there are more: call again with the same filters and that cursor " +
        "to get the next page. Only fetch more pages if the user needs them. For totals, trends, rankings or a chart use get_sales_summary; to enter a new order use open_order_form.",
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
        totalOrders: z.number().int().describe("How many orders match the filters, across all pages."),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.orders.uri } },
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
      const { orders, more, total } = await forTenant(ctx, (client, orgId) => listOrders(client, orgId, filters, after, limit));
      const last = orders.at(-1);
      const nextCursor = more && last ? await encodeCursor({ orderDate: last.orderDate, orderId: last.orderId }, filters) : null;
      // orderId is our internal key: it only goes into the cursor, not to the model.
      const shown = orders.map(({ orderId: _orderId, ...order }) => order);
      // Some clients show the model only this text, not the structured result. So the text must be
      // enough to page with: every order on the page (at most 50), and the cursor itself.
      const text = shown.length
        ? `${shown.length} order(s) of ${total} matching${nextCursor ? ", more available" : ", no more"}:\n` +
          shown.map((o) => `- ${o.orderNumber} ${o.orderDate} ${o.customer} (${o.city}): ${o.lines} line(s), Rs ${o.total}`).join("\n") +
          (nextCursor ? `\nFor the next page, call list_orders again with the same filters and cursor: ${nextCursor}` : "")
        : "No orders match these filters.";
      return ok(text, { orders: shown, nextCursor, totalOrders: total });
    }),
  );

  registerAppTool(
    server,
    "get_sales_summary",
    {
      title: "Summarize sales",
      description:
        "Show a SALES CHART on screen: use it for totals, trends, comparisons and rankings, or whenever the user asks for a chart or graph. " +
        "Totals your company's sales (Rs) grouped by month (oldest first), by product or by customer (largest revenue first), " +
        "optionally within a date range. Returns up to `limit` groups plus totals for the whole range, and truncated=true when " +
        "more groups exist than were returned. Use this for totals and rankings; use list_orders for a table of individual orders.",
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
      _meta: { ui: { resourceUri: WIDGETS.chart.uri } },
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

  registerAppTool(
    server,
    "open_order_form",
    {
      title: "Open the new order form",
      description:
        "Show an ORDER FORM on screen, where the user picks a customer, products and quantities and places the order themselves. " +
        "Use it when the user wants to make or enter a new order and has not said everything in the chat. " +
        "Opening the form creates nothing. If the user already gave the customer, products and quantities, use create_order instead. " +
        "To look at past orders use list_orders.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        customers: z.array(z.object({ name: z.string(), city: z.string() })),
        products: z.array(z.object({ name: z.string(), price: z.number() })),
        truncated: z.boolean().describe("True if the company has more than 200 customers or products and only the first are listed."),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.form.uri } },
    },
    guard(async (_args, ctx) => {
      const choices = await forTenant(ctx, (client, orgId) => orderFormChoices(client, orgId, 200));
      // The names are in the text too, so a client with no screens can still take the order by chat.
      const text =
        "The order form is ready. If no form is visible, ask the user for the customer, products and quantities, then call create_order.\n" +
        `Customers: ${choices.customers.map((c) => c.name).join(", ") || "none yet"}\n` +
        `Products: ${choices.products.map((p) => `${p.name} (Rs ${p.price})`).join(", ") || "none yet"}`;
      return ok(text, choices);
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

  registerCompanyTools(server);
  registerWidgets(server);

  return server;
}

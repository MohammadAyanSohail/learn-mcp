import type { Client } from "pg";

// Every query the sales tools can run. The model only ever picks a name from these lists: it never
// sends SQL, and every query is a fixed, parameterized statement with the company as $1, so a
// question can only ever see the signed-in user's own company.

export type Row = Record<string, string | number | null>;

// Money and counts come back from Postgres as text (numeric and bigint are bigger than a JS number).
// Our amounts are small, so we turn them into numbers for the model and for structured content.
function tidy(rows: Record<string, unknown>[]): Row[] {
  return rows.map((row) =>
    Object.fromEntries(
      Object.entries(row).map(([key, value]) => [
        key,
        value === null ? null : value instanceof Date ? value.toISOString().slice(0, 10) : typeof value === "number" ? value : /^-?\d+(\.\d+)?$/.test(String(value)) ? Number(value) : String(value),
      ]),
    ),
  );
}

// ---------- describe_schema ----------

const TABLES = ["categories", "products", "customers", "orders", "order_items"] as const;

export type TableInfo = {
  table: string;
  rowsInYourCompany: number;
  columns: { name: string; type: string; nullable: boolean }[];
  primaryKey: string[];
  foreignKeys: { columns: string[]; references: string }[];
  unique: string[][];
};

export async function describeSchema(client: Client, orgId: string): Promise<TableInfo[]> {
  // The structure is the same for every company; only the row counts are the caller's own.
  const columns = await client.query<{ table_name: string; column_name: string; data_type: string; is_nullable: string }>(
    `SELECT table_name, column_name, data_type, is_nullable
     FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = ANY($1)
     ORDER BY table_name, ordinal_position`,
    [TABLES],
  );
  const constraints = await client.query<{ table_name: string; type: string; columns: string[]; references: string | null }>(
    `SELECT c.conrelid::regclass::text AS table_name, c.contype AS type,
            array(SELECT a.attname FROM unnest(c.conkey) WITH ORDINALITY k(n, i)
                  JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.n ORDER BY k.i)::text[] AS columns,
            CASE WHEN c.contype = 'f' THEN c.confrelid::regclass::text END AS references
     FROM pg_constraint c
     WHERE c.conrelid::regclass::text = ANY($1) AND c.contype IN ('p', 'f', 'u')
     ORDER BY 1, 2`,
    [TABLES],
  );
  const counts = await client.query<{ table_name: string; n: number }>(
    TABLES.map((t) => `SELECT '${t}' AS table_name, count(*)::int AS n FROM ${t} WHERE org_id = $1`).join(" UNION ALL "),
    [orgId],
  );

  return TABLES.map((table) => {
    const mine = constraints.rows.filter((c) => c.table_name === table);
    return {
      table,
      rowsInYourCompany: counts.rows.find((c) => c.table_name === table)?.n ?? 0,
      columns: columns.rows
        .filter((c) => c.table_name === table)
        .map((c) => ({ name: c.column_name, type: c.data_type, nullable: c.is_nullable === "YES" })),
      primaryKey: mine.find((c) => c.type === "p")?.columns ?? [],
      foreignKeys: mine.filter((c) => c.type === "f").map((c) => ({ columns: c.columns, references: c.references ?? "" })),
      unique: mine.filter((c) => c.type === "u").map((c) => c.columns),
    };
  });
}

// ---------- answer_business_question ----------

// Revenue is quantity times the price actually paid on each line (order_items.unit_price).
const LINE_REVENUE = "oi.quantity * oi.unit_price";

// Every order line with its order. Shared by the grouped queries below and by list_orders.
const ORDER_LINES = "orders o JOIN order_items oi USING (org_id, order_id)";

// "Only orders between $from and $to", where either end may be NULL (no limit on that side).
// The numbers are the positions of the two parameters in the query.
function inDateRange(from: number, to: number): string {
  return `($${from}::date IS NULL OR o.order_date >= $${from}::date) AND ($${to}::date IS NULL OR o.order_date <= $${to}::date)`;
}

// Sales grouped by month, product or customer: the queries behind three business questions and
// get_sales_summary, written once so the two tools can never disagree.
export const GROUPINGS = {
  month: {
    columns: `to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month, count(DISTINCT o.order_id)::int AS orders`,
    joins: "",
    groupBy: "1",
    orderBy: "1", // oldest month first
  },
  product: {
    columns: "p.name AS product, sum(oi.quantity)::int AS units",
    joins: "JOIN products p USING (org_id, product_id)",
    groupBy: "p.name",
    orderBy: "revenue DESC, p.name",
  },
  customer: {
    columns: "c.name AS customer, c.city, count(DISTINCT o.order_id)::int AS orders",
    joins: "JOIN customers c USING (org_id, customer_id)",
    groupBy: "c.name, c.city",
    orderBy: "revenue DESC, c.name",
  },
} as const;
export type Grouping = keyof typeof GROUPINGS;
export const GROUPING_NAMES = Object.keys(GROUPINGS) as [Grouping, ...Grouping[]];

// Parameters: $1 the company; with dated, $2 and $3 the date range; with limited, the last one is
// the row limit.
function groupedSql(grouping: Grouping, { dated, limited }: { dated: boolean; limited: boolean }): string {
  const g = GROUPINGS[grouping];
  return `SELECT ${g.columns}, round(sum(${LINE_REVENUE}), 2) AS revenue
          FROM ${ORDER_LINES} ${g.joins}
          WHERE o.org_id = $1${dated ? ` AND ${inDateRange(2, 3)}` : ""}
          GROUP BY ${g.groupBy} ORDER BY ${g.orderBy}${limited ? ` LIMIT $${dated ? 4 : 2}` : ""}`;
}

export const QUESTIONS = {
  monthly_revenue: {
    describe: "Revenue and number of orders for each month, oldest first.",
    sql: groupedSql("month", { dated: false, limited: false }),
    limited: false,
  },
  top_products: {
    describe: "Best-selling products by revenue, with units sold.",
    sql: groupedSql("product", { dated: false, limited: true }),
    limited: true,
  },
  top_customers: {
    describe: "Customers who spent the most, with their number of orders.",
    sql: groupedSql("customer", { dated: false, limited: true }),
    limited: true,
  },
  revenue_by_category: {
    describe: "Revenue and units for each product category, largest first.",
    sql: `SELECT cat.name AS category, sum(oi.quantity)::int AS units, round(sum(${LINE_REVENUE}), 2) AS revenue
          FROM order_items oi JOIN products p USING (org_id, product_id) JOIN categories cat USING (org_id, category_id)
          WHERE oi.org_id = $1 GROUP BY cat.name ORDER BY revenue DESC`,
    limited: false,
  },
  revenue_by_city: {
    describe: "Revenue and number of customers for each customer city, largest first.",
    sql: `SELECT c.city, count(DISTINCT c.customer_id)::int AS customers, round(sum(${LINE_REVENUE}), 2) AS revenue
          FROM customers c JOIN orders o USING (org_id, customer_id) JOIN order_items oi USING (org_id, order_id)
          WHERE c.org_id = $1 GROUP BY c.city ORDER BY revenue DESC`,
    limited: false,
  },
  average_order_value: {
    describe: "Number of orders, total revenue and the average value of one order.",
    sql: `SELECT count(*)::int AS orders, round(sum(total), 2) AS revenue, round(avg(total), 2) AS average_order_value
          FROM (SELECT o.order_id, sum(${LINE_REVENUE}) AS total
                FROM orders o JOIN order_items oi USING (org_id, order_id)
                WHERE o.org_id = $1 GROUP BY o.order_id) t`,
    limited: false,
  },
  largest_orders: {
    describe: "The biggest single orders by value, with customer, date and number of lines.",
    sql: `SELECT o.order_number, o.order_date, c.name AS customer, count(*)::int AS lines, round(sum(${LINE_REVENUE}), 2) AS total
          FROM orders o JOIN customers c USING (org_id, customer_id) JOIN order_items oi USING (org_id, order_id)
          WHERE o.org_id = $1 GROUP BY o.order_number, o.order_date, c.name ORDER BY total DESC LIMIT $2`,
    limited: true,
  },
  inactive_customers: {
    describe: "Customers with no order in the last 60 days of sales data, longest silent first.",
    sql: `SELECT c.name AS customer, c.email, max(o.order_date) AS last_order
          FROM customers c LEFT JOIN orders o USING (org_id, customer_id)
          WHERE c.org_id = $1
          GROUP BY c.name, c.email
          HAVING max(o.order_date) IS NULL
              OR max(o.order_date) < (SELECT max(order_date) FROM orders WHERE org_id = $1) - 60
          ORDER BY last_order NULLS FIRST`,
    limited: false,
  },
  products_never_sold: {
    describe: "Products in the catalogue that appear on no order line.",
    sql: `SELECT p.name AS product, p.list_price
          FROM products p
          WHERE p.org_id = $1
            AND NOT EXISTS (SELECT 1 FROM order_items oi WHERE oi.org_id = p.org_id AND oi.product_id = p.product_id)
          ORDER BY p.name`,
    limited: false,
  },
  price_changes: {
    describe: "Products sold at more than one price, with the lowest and highest price paid and today's list price.",
    sql: `SELECT p.name AS product, min(oi.unit_price) AS lowest_paid, max(oi.unit_price) AS highest_paid, p.list_price
          FROM order_items oi JOIN products p USING (org_id, product_id)
          WHERE oi.org_id = $1 GROUP BY p.name, p.list_price
          HAVING count(DISTINCT oi.unit_price) > 1 ORDER BY p.name`,
    limited: false,
  },
} as const;

export type Question = keyof typeof QUESTIONS;
export const QUESTION_NAMES = Object.keys(QUESTIONS) as [Question, ...Question[]];

export async function answer(client: Client, orgId: string, question: Question, limit: number): Promise<Row[]> {
  const q = QUESTIONS[question];
  const { rows } = await client.query(q.sql, q.limited ? [orgId, limit] : [orgId]);
  return tidy(rows);
}

// ---------- get_sales_summary ----------

export type DateRange = { from?: string; to?: string };

export async function summarize(client: Client, orgId: string, grouping: Grouping, range: DateRange, limit: number) {
  const dates = [range.from ?? null, range.to ?? null];
  // One row more than asked for tells us whether there are more groups, without counting them all.
  const { rows } = await client.query(groupedSql(grouping, { dated: true, limited: true }), [orgId, ...dates, limit + 1]);
  // Totals over every group in the range, not only the ones shown, so "of which" answers are right.
  const totals = await client.query(
    `SELECT count(DISTINCT o.order_id)::int AS orders, coalesce(round(sum(${LINE_REVENUE}), 2), 0) AS revenue
     FROM ${ORDER_LINES} WHERE o.org_id = $1 AND ${inDateRange(2, 3)}`,
    [orgId, ...dates],
  );
  const [total] = tidy(totals.rows);
  return {
    groups: tidy(rows.slice(0, limit)),
    truncated: rows.length > limit,
    totals: { orders: Number(total.orders), revenue: Number(total.revenue) },
  };
}

// ---------- list_orders ----------

export type OrderFilters = DateRange & { customer?: string; product?: string };
export type OrderSummary = { orderNumber: string; orderDate: string; customer: string; city: string; lines: number; total: number };

// Where list_orders stopped: the last order shown. The next page starts just after it.
export type OrderCursor = { orderDate: string; orderId: number };

// The model's text goes into ILIKE as a parameter (so never into the SQL itself), but % and _
// would still act as wildcards there. Escaping them makes "50%" mean the characters 5, 0 and %.
function contains(text: string | undefined): string | null {
  return text === undefined ? null : `%${text.replace(/[\\%_]/g, "\\$&")}%`;
}

export async function listOrders(
  client: Client,
  orgId: string,
  filters: OrderFilters,
  after: OrderCursor | null,
  limit: number,
): Promise<{ orders: (OrderSummary & { orderId: number })[]; more: boolean; total: number }> {
  // The same filters for the page and for the count, so the two can never disagree.
  const matching = `o.org_id = $1
       AND ${inDateRange(2, 3)}
       AND ($4::text IS NULL OR c.name ILIKE $4 ESCAPE '\\')
       -- An order "has" a product if any of its lines does; its total still counts every line.
       AND ($5::text IS NULL OR EXISTS (
             SELECT 1 FROM order_items pi JOIN products p USING (org_id, product_id)
             WHERE pi.org_id = o.org_id AND pi.order_id = o.order_id AND p.name ILIKE $5 ESCAPE '\\'))`;
  const filterValues = [orgId, filters.from ?? null, filters.to ?? null, contains(filters.customer), contains(filters.product)];
  const counted = await client.query<{ n: number }>(
    `SELECT count(DISTINCT o.order_id)::int AS n FROM ${ORDER_LINES} JOIN customers c USING (org_id, customer_id) WHERE ${matching}`,
    filterValues,
  );
  const { rows } = await client.query(
    `SELECT o.order_id, o.order_number, o.order_date::text AS order_date, c.name AS customer, c.city,
            count(*)::int AS lines, round(sum(${LINE_REVENUE}), 2) AS total
     FROM ${ORDER_LINES} JOIN customers c USING (org_id, customer_id)
     WHERE ${matching}
       -- Keyset pagination: newest first, and the next page starts strictly after the cursor's order.
       AND ($6::date IS NULL OR (o.order_date, o.order_id) < ($6::date, $7::int))
     GROUP BY o.order_id, o.order_number, o.order_date, c.name, c.city
     ORDER BY o.order_date DESC, o.order_id DESC
     LIMIT $8`,
    [
      ...filterValues,
      after?.orderDate ?? null,
      after?.orderId ?? null,
      limit + 1, // one extra row says whether there is a next page
    ],
  );
  const orders = rows.slice(0, limit).map((r) => ({
    orderId: Number(r.order_id),
    orderNumber: String(r.order_number),
    orderDate: String(r.order_date),
    customer: String(r.customer),
    city: String(r.city),
    lines: Number(r.lines),
    total: Number(r.total),
  }));
  return { orders, more: rows.length > limit, total: counted.rows[0].n };
}

// The cursor the model carries between calls. It is opaque on purpose (the model should pass it
// back, not edit it), holds no company id (the company always comes from the token), and carries a
// fingerprint of the filters, so a cursor can't be reused with different filters by mistake.
async function fingerprint(filters: OrderFilters): Promise<string> {
  const canonical = JSON.stringify([filters.from ?? null, filters.to ?? null, filters.customer ?? null, filters.product ?? null]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return [...new Uint8Array(digest).slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function encodeCursor(position: OrderCursor, filters: OrderFilters): Promise<string> {
  const json = JSON.stringify({ d: position.orderDate, i: position.orderId, f: await fingerprint(filters) });
  return btoa(json).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

// Returns the position, or a reason the cursor can't be used.
export async function decodeCursor(cursor: string, filters: OrderFilters): Promise<OrderCursor | { problem: "invalid" | "filters_changed" }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(atob(cursor.replaceAll("-", "+").replaceAll("_", "/")));
  } catch {
    return { problem: "invalid" };
  }
  const p = parsed as { d?: unknown; i?: unknown; f?: unknown };
  if (typeof p.d !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(p.d) || !Number.isInteger(p.i) || typeof p.f !== "string") {
    return { problem: "invalid" };
  }
  if (p.f !== (await fingerprint(filters))) return { problem: "filters_changed" };
  return { orderDate: p.d, orderId: p.i as number };
}

// ---------- open_order_form ----------

// The names a person picks from in the order form: the caller's company only, at most `limit` of each.
export async function orderFormChoices(client: Client, orgId: string, limit: number) {
  const customers = await client.query<{ name: string; city: string }>("SELECT name, city FROM customers WHERE org_id = $1 ORDER BY name LIMIT $2", [orgId, limit + 1]);
  const products = await client.query<{ name: string; price: string }>("SELECT name, list_price AS price FROM products WHERE org_id = $1 ORDER BY name LIMIT $2", [orgId, limit + 1]);
  return {
    customers: customers.rows.slice(0, limit),
    products: products.rows.slice(0, limit).map((p) => ({ name: p.name, price: Number(p.price) })),
    truncated: customers.rows.length > limit || products.rows.length > limit,
  };
}

// ---------- compare_designs ----------

// Each comparison asks the same question of the old spreadsheet (staging.flat_sales) and of the
// normalized tables, so the difference shows what the flat design gets wrong.
export const COMPARISONS = {
  customer_cities: {
    describe: "Which city each customer is in.",
    flat: `SELECT customer_name AS customer, string_agg(DISTINCT customer_city, ' / ') AS city, count(DISTINCT customer_city)::int AS cities
           FROM staging.flat_sales WHERE org_id = $1 GROUP BY customer_name ORDER BY customer_name`,
    normalized: `SELECT name AS customer, city, 1 AS cities FROM customers WHERE org_id = $1 ORDER BY name`,
    anomaly:
      "Update anomaly: the spreadsheet stores a customer's city on every row, so the copies can disagree " +
      "(a customer shows two cities). The normalized design stores it once, in customers.",
  },
  product_catalogue: {
    describe: "How many different products the company sells.",
    flat: `SELECT count(DISTINCT product_name)::int AS products,
                  count(DISTINCT product_name) FILTER (WHERE product_name LIKE '%,%')::int AS cells_holding_a_list
           FROM staging.flat_sales WHERE org_id = $1`,
    normalized: `SELECT count(*)::int AS products, 0 AS cells_holding_a_list FROM products WHERE org_id = $1`,
    anomaly:
      "1NF violation: some spreadsheet cells hold several products, so each list is counted as a product of its own. " +
      "The normalized design has one row per product.",
  },
  revenue_by_category: {
    describe: "Revenue for each product category.",
    flat: `SELECT product_category AS category, round(sum(quantity * unit_price), 2) AS revenue,
                  count(*) FILTER (WHERE unit_price IS NULL)::int AS rows_without_a_price
           FROM staging.flat_sales WHERE org_id = $1 GROUP BY product_category ORDER BY product_category`,
    normalized: `SELECT cat.name AS category, round(sum(oi.quantity * oi.unit_price), 2) AS revenue, 0 AS rows_without_a_price
                 FROM order_items oi JOIN products p USING (org_id, product_id) JOIN categories cat USING (org_id, category_id)
                 WHERE oi.org_id = $1 GROUP BY cat.name ORDER BY cat.name`,
    anomaly:
      "1NF violation: rows that list several products have a list of categories in one cell and no price, so they " +
      "create made-up categories and their revenue is missing. The normalized design splits them into priced lines.",
  },
  rows_needed: {
    describe: "How many rows each design needs to hold the same sales.",
    flat: `SELECT count(*)::int AS rows, count(DISTINCT order_number)::int AS orders FROM staging.flat_sales WHERE org_id = $1`,
    normalized: `SELECT (SELECT count(*) FROM order_items WHERE org_id = $1)::int AS rows,
                        (SELECT count(*) FROM orders WHERE org_id = $1)::int AS orders`,
    anomaly:
      "Redundancy: the spreadsheet repeats each order's date and customer on every line. The normalized design keeps " +
      "them once per order, and each line holds only its own product, quantity and price.",
  },
} as const;

export type Comparison = keyof typeof COMPARISONS;
export const COMPARISON_NAMES = Object.keys(COMPARISONS) as [Comparison, ...Comparison[]];

export async function compare(client: Client, orgId: string, comparison: Comparison) {
  const c = COMPARISONS[comparison];
  const flat = tidy((await client.query(c.flat, [orgId])).rows);
  const normalized = tidy((await client.query(c.normalized, [orgId])).rows);
  // A row that appears in one design but not the other is a difference worth pointing out.
  const key = (r: Row) => JSON.stringify(r);
  const inNormalized = new Set(normalized.map(key));
  const inFlat = new Set(flat.map(key));
  return {
    flat,
    normalized,
    onlyInFlat: flat.filter((r) => !inNormalized.has(key(r))),
    onlyInNormalized: normalized.filter((r) => !inFlat.has(key(r))),
    anomaly: c.anomaly,
  };
}

// ---------- create_order ----------

export type NewOrder = {
  customer: string; // a customer's name or email, in the caller's company
  lines: { product: string; quantity: number }[]; // product names, each at most once
  orderDate?: string; // YYYY-MM-DD; today when left out
  clientRequestId?: string; // optional idempotency key (a UUID)
};

// What writeOrder needs once names have been turned into this company's ids.
export type OrderPlan = {
  customerId: number;
  lines: { productId: number; quantity: number }[];
  orderDate: string | null;
  clientRequestId: string | null;
};

export type CreatedOrder = {
  orderNumber: string;
  orderDate: string;
  customer: string;
  city: string;
  lines: { product: string; quantity: number; unitPrice: number; lineTotal: number }[];
  total: number;
  replayed: boolean; // true when a retry with the same clientRequestId found the first order
};

// Step 1, read-only: check the customer and products exist in the caller's company. Problems come
// back as plain sentences the model can act on (with the valid names), not as exceptions.
export async function planOrder(client: Client, orgId: string, input: NewOrder): Promise<OrderPlan | { problem: string }> {
  const customers = await client.query<{ customer_id: number }>(
    "SELECT customer_id FROM customers WHERE org_id = $1 AND (lower(name) = lower($2) OR lower(email) = lower($2))",
    [orgId, input.customer],
  );
  if (customers.rows.length !== 1) {
    const names = await client.query<{ name: string }>("SELECT name FROM customers WHERE org_id = $1 ORDER BY name LIMIT 30", [orgId]);
    const list = names.rows.map((r) => r.name).join(", ") || "(your company has no customers yet)";
    return {
      problem:
        customers.rows.length === 0
          ? `No customer called "${input.customer}" in your company. Nothing was created. Customers: ${list}.`
          : `More than one customer is called "${input.customer}". Nothing was created. Use the customer's email instead.`,
    };
  }

  const wanted = input.lines.map((l) => l.product.toLowerCase());
  const products = await client.query<{ product_id: number; name: string }>(
    "SELECT product_id, name FROM products WHERE org_id = $1 AND lower(name) = ANY($2::text[])",
    [orgId, wanted],
  );
  const idByName = new Map(products.rows.map((r) => [r.name.toLowerCase(), r.product_id]));
  const unknown = input.lines.filter((l) => !idByName.has(l.product.toLowerCase())).map((l) => `"${l.product}"`);
  if (unknown.length) {
    const names = await client.query<{ name: string }>("SELECT name FROM products WHERE org_id = $1 ORDER BY name LIMIT 50", [orgId]);
    const list = names.rows.map((r) => r.name).join(", ") || "(your company has no products yet)";
    return { problem: `Unknown product(s) ${unknown.join(", ")}. Nothing was created. Products you can order: ${list}.` };
  }

  return {
    customerId: customers.rows[0].customer_id,
    lines: input.lines.map((l) => ({ productId: idByName.get(l.product.toLowerCase())!, quantity: l.quantity })),
    orderDate: input.orderDate ?? null,
    clientRequestId: input.clientRequestId ?? null,
  };
}

// Step 2: write the order and all its lines. It must run inside forTenant, which wraps it in ONE
// transaction: either everything is saved or, if anything fails (a line, the network, a
// constraint), the ROLLBACK leaves the database exactly as it was, never an order with half its lines.
export async function writeOrder(client: Client, orgId: string, plan: OrderPlan): Promise<CreatedOrder> {
  // One order at a time per company, until forTenant commits or rolls back. Two calls at once could otherwise
  // both read the same "next order number", or both miss the other's clientRequestId.
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('create_order:' || $1, 0))", [orgId]);

  if (plan.clientRequestId) {
    const earlier = await client.query<{ order_id: number }>(
      "SELECT order_id FROM orders WHERE org_id = $1 AND client_request_id = $2",
      [orgId, plan.clientRequestId],
    );
    if (earlier.rows.length) return readOrder(client, orgId, earlier.rows[0].order_id, true);
  }

  const next = await client.query<{ id: number }>("SELECT coalesce(max(order_id), 0) + 1 AS id FROM orders WHERE org_id = $1", [orgId]);
  const orderId = next.rows[0].id;
  await client.query(
    `INSERT INTO orders (org_id, order_id, order_number, customer_id, order_date, client_request_id)
     VALUES ($1, $2, 'SO-' || (1000 + $2::int), $3, coalesce($4::date, current_date), $5)`,
    [orgId, orderId, plan.customerId, plan.orderDate, plan.clientRequestId],
  );

  for (const [i, line] of plan.lines.entries()) {
    // unit_price is copied from today's list_price, inside the same transaction (step 5's
    // design): a later price change never alters what this order cost.
    const inserted = await client.query(
      `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       SELECT $1, $2, $3, product_id, $5, list_price FROM products WHERE org_id = $1 AND product_id = $4`,
      [orgId, orderId, i + 1, line.productId, line.quantity],
    );
    if (inserted.rowCount !== 1) throw new Error(`order line ${i + 1}: product ${line.productId} is not in this company`);
  }

  return readOrder(client, orgId, orderId, false);
}

async function readOrder(client: Client, orgId: string, orderId: number, replayed: boolean): Promise<CreatedOrder> {
  const { rows } = await client.query(
    `SELECT o.order_number, o.order_date::text AS order_date, c.name AS customer, c.city,
            p.name AS product, oi.quantity, oi.unit_price, round(${LINE_REVENUE}, 2) AS line_total
     FROM ${ORDER_LINES} JOIN customers c USING (org_id, customer_id) JOIN products p USING (org_id, product_id)
     WHERE o.org_id = $1 AND o.order_id = $2
     ORDER BY oi.line_no`,
    [orgId, orderId],
  );
  const lines = rows.map((r) => ({ product: String(r.product), quantity: Number(r.quantity), unitPrice: Number(r.unit_price), lineTotal: Number(r.line_total) }));
  return {
    orderNumber: String(rows[0].order_number),
    orderDate: String(rows[0].order_date),
    customer: String(rows[0].customer),
    city: String(rows[0].city),
    lines,
    total: Math.round(lines.reduce((t, l) => t + l.lineTotal, 0) * 100) / 100,
    replayed,
  };
}

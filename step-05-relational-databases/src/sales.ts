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

export const QUESTIONS = {
  monthly_revenue: {
    describe: "Revenue and number of orders for each month, oldest first.",
    sql: `SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
                 count(DISTINCT o.order_id)::int AS orders, round(sum(${LINE_REVENUE}), 2) AS revenue
          FROM orders o JOIN order_items oi USING (org_id, order_id)
          WHERE o.org_id = $1 GROUP BY 1 ORDER BY 1`,
    limited: false,
  },
  top_products: {
    describe: "Best-selling products by revenue, with units sold.",
    sql: `SELECT p.name AS product, sum(oi.quantity)::int AS units, round(sum(${LINE_REVENUE}), 2) AS revenue
          FROM order_items oi JOIN products p USING (org_id, product_id)
          WHERE oi.org_id = $1 GROUP BY p.name ORDER BY revenue DESC LIMIT $2`,
    limited: true,
  },
  top_customers: {
    describe: "Customers who spent the most, with their number of orders.",
    sql: `SELECT c.name AS customer, c.city, count(DISTINCT o.order_id)::int AS orders, round(sum(${LINE_REVENUE}), 2) AS revenue
          FROM customers c JOIN orders o USING (org_id, customer_id) JOIN order_items oi USING (org_id, order_id)
          WHERE c.org_id = $1 GROUP BY c.name, c.city ORDER BY revenue DESC LIMIT $2`,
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

import type { Client } from "pg";
import { z } from "zod";
import { MAX_ROWS, type CsvRow } from "./csv";

// Bulk imports: the queue message, and the SQL. Every function that takes a client must run inside
// inTenant or forTenant, so row-level security is in force.

export const ROWS_PER_MESSAGE = 50;

const rowSchema = z.object({
  row: z.number().int().min(1).max(MAX_ROWS),
  customer: z.string(),
  product: z.string(),
  quantity: z.string(),
  orderDate: z.string(),
  unitPrice: z.string(),
});

// What travels on the queue. The envelope (step 7) says who asked. It is not permission: the consumer
// checks the person's membership and role again before it writes.
export const messageSchema = z.object({
  orgId: z.string().min(1),
  userId: z.string().min(1),
  requestId: z.string().min(1),
  importId: z.uuid(),
  rows: z.array(rowSchema).min(1).max(ROWS_PER_MESSAGE),
});
export type ImportMessage = z.infer<typeof messageSchema>;

export function chunk(rows: CsvRow[]): CsvRow[][] {
  const chunks: CsvRow[][] = [];
  for (let i = 0; i < rows.length; i += ROWS_PER_MESSAGE) chunks.push(rows.slice(i, i + ROWS_PER_MESSAGE));
  return chunks;
}

export async function createImport(client: Client, orgId: string, userId: string, importId: string, totalRows: number): Promise<void> {
  await client.query("INSERT INTO imports (org_id, import_id, user_id, total_rows) VALUES ($1, $2, $3, $4)", [orgId, importId, userId, totalRows]);
}

export async function findImport(client: Client, orgId: string, importId: string) {
  const { rows } = await client.query<{ user_id: string; total_rows: number; refused_reason: string | null }>(
    "SELECT user_id, total_rows, refused_reason FROM imports WHERE org_id = $1 AND import_id = $2",
    [orgId, importId],
  );
  return rows[0] ?? null;
}

export async function refuseImport(client: Client, orgId: string, importId: string, reason: string): Promise<void> {
  // The first reason wins: a later message must not overwrite it.
  await client.query("UPDATE imports SET refused_reason = $3 WHERE org_id = $1 AND import_id = $2 AND refused_reason IS NULL", [orgId, importId, reason]);
}

export async function failRows(client: Client, orgId: string, importId: string, rows: { row: number }[], reason: string): Promise<void> {
  await client.query(
    `INSERT INTO import_rows (org_id, import_id, row_no, reason)
     SELECT $1, $2, n, $4 FROM unnest($3::int[]) AS n
     ON CONFLICT DO NOTHING`,
    [orgId, importId, rows.map((r) => r.row), reason],
  );
}

type Ready = { row: number; customerId: number; productId: number; quantity: number; orderDate: string | null; unitPrice: number | null };

function checkRow(row: CsvRow, customers: Map<string, number[]>, products: Map<string, number>, today: string): Ready | string {
  if (!row.customer && !row.product) return "The line does not have exactly 5 values.";
  const customer = customers.get(row.customer.toLowerCase());
  if (!customer) return `No customer called "${row.customer}" in your company.`;
  if (customer.length > 1) return `More than one customer is called "${row.customer}". Use the email instead.`;
  const productId = products.get(row.product.toLowerCase());
  if (!productId) return `Unknown product "${row.product}".`;
  const quantity = Number(row.quantity);
  if (!/^\d+$/.test(row.quantity) || quantity < 1 || quantity > 1000) return `Quantity "${row.quantity}" must be a whole number from 1 to 1000.`;
  if (row.orderDate && !z.iso.date().safeParse(row.orderDate).success) return `Date "${row.orderDate}" is not a real date written as YYYY-MM-DD.`;
  if (row.orderDate > today) return `Date ${row.orderDate} is in the future.`;
  const unitPrice = row.unitPrice ? Number(row.unitPrice) : null;
  if (unitPrice !== null && (!/^\d{1,8}(\.\d{1,2})?$/.test(row.unitPrice) || unitPrice <= 0)) return `Price "${row.unitPrice}" must be a positive amount such as 950 or 949.50.`;
  return { row: row.row, customerId: customer[0], productId, quantity, orderDate: row.orderDate || null, unitPrice };
}

// Writes one message's rows: each good row becomes an order with one line, each bad row gets a
// reason. It runs in ONE transaction, so a failure leaves nothing behind and the retry starts clean.
export async function importRows(client: Client, orgId: string, importId: string, rows: CsvRow[]): Promise<{ done: number; failed: number }> {
  // The same lock as create_order, so two writers never take the same order number.
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('create_order:' || $1, 0))", [orgId]);

  // Rows handled by an earlier delivery of this message are skipped. This is what makes retries safe.
  const earlier = await client.query<{ row_no: number }>(
    "SELECT row_no FROM import_rows WHERE org_id = $1 AND import_id = $2 AND row_no = ANY($3::int[])",
    [orgId, importId, rows.map((r) => r.row)],
  );
  const handled = new Set(earlier.rows.map((r) => r.row_no));
  const pending = rows.filter((r) => !handled.has(r.row));
  if (!pending.length) return { done: 0, failed: 0 };

  const customers = new Map<string, number[]>();
  for (const c of (await client.query<{ customer_id: number; name: string; email: string }>("SELECT customer_id, name, email FROM customers WHERE org_id = $1", [orgId])).rows) {
    for (const key of [c.name.toLowerCase(), c.email.toLowerCase()]) customers.set(key, [...(customers.get(key) ?? []), c.customer_id]);
  }
  const products = new Map(
    (await client.query<{ product_id: number; name: string }>("SELECT product_id, name FROM products WHERE org_id = $1", [orgId])).rows.map((p) => [p.name.toLowerCase(), p.product_id]),
  );
  const today = new Date().toISOString().slice(0, 10);
  let orderId = (await client.query<{ id: number }>("SELECT coalesce(max(order_id), 0) AS id FROM orders WHERE org_id = $1", [orgId])).rows[0].id;

  let done = 0;
  for (const row of pending) {
    const checked = checkRow(row, customers, products, today);
    if (typeof checked === "string") {
      await failRows(client, orgId, importId, [row], checked);
      continue;
    }
    orderId += 1;
    await client.query(
      `INSERT INTO orders (org_id, order_id, order_number, customer_id, order_date)
       VALUES ($1, $2, 'SO-' || (1000 + $2::int), $3, coalesce($4::date, current_date))`,
      [orgId, orderId, checked.customerId, checked.orderDate],
    );
    // An old order keeps the price that was really charged; an empty unit_price means today's list price.
    await client.query(
      `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       SELECT $1, $2, 1, product_id, $4, coalesce($5::numeric, list_price) FROM products WHERE org_id = $1 AND product_id = $3`,
      [orgId, orderId, checked.productId, checked.quantity, checked.unitPrice],
    );
    await client.query("INSERT INTO import_rows (org_id, import_id, row_no, order_id) VALUES ($1, $2, $3, $4)", [orgId, importId, checked.row, orderId]);
    done += 1;
  }
  return { done, failed: pending.length - done };
}

const MAX_FAILURES_SHOWN = 10;

// Only the caller's own imports: the company comes from the transaction, the user is checked here.
export async function importStatus(client: Client, orgId: string, userId: string, importId: string) {
  const found = await findImport(client, orgId, importId);
  if (!found || found.user_id !== userId) return null;
  const counts = (
    await client.query<{ done: number; failed: number }>(
      `SELECT count(order_id)::int AS done, count(reason)::int AS failed FROM import_rows WHERE org_id = $1 AND import_id = $2`,
      [orgId, importId],
    )
  ).rows[0];
  const failures = (
    await client.query<{ row: number; reason: string }>(
      "SELECT row_no AS row, reason FROM import_rows WHERE org_id = $1 AND import_id = $2 AND reason IS NOT NULL ORDER BY row_no LIMIT $3",
      [orgId, importId, MAX_FAILURES_SHOWN],
    )
  ).rows;
  const processed = counts.done + counts.failed;
  const status: "queued" | "running" | "finished" | "refused" =
    found.refused_reason !== null ? "refused" : processed >= found.total_rows ? "finished" : processed === 0 ? "queued" : "running";
  return {
    importId,
    status,
    finished: status === "finished" || status === "refused",
    totalRows: found.total_rows,
    rowsDone: counts.done,
    rowsFailed: counts.failed,
    refusedReason: found.refused_reason,
    failures,
    moreFailures: counts.failed - failures.length,
  };
}

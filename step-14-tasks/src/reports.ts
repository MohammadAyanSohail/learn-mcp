import type { Client } from "pg";
import { summarize } from "./sales";

// Year-end reports: the SQL and the adding up. Every function that takes a client must run inside
// inTenant or forTenant, so row-level security is in force.

export type ReportStatus =
  | "awaiting_confirmation"
  | "building"
  | "awaiting_approval"
  | "published"
  | "expired"
  | "refused"
  | "failed"
  | "cancelled";

export const MAX_YEARS = 5; // the most one report may cover

export type Ranked = { name: string; revenue: number };

// What one month's step hands back: totals only, never the orders. A step result may be 1 MiB at most.
export type MonthTotals = { month: string; orders: number; revenue: number; products: Ranked[]; customers: Ranked[] };

export type ReportTotals = {
  orders: number;
  revenue: number;
  months: { month: string; orders: number; revenue: number }[];
  products: Ranked[];
  customers: Ranked[];
};

const MAX_GROUPS = 1000; // products or customers kept per month
const TOP = 10; // products and customers kept in the finished report

export function monthRange(year: number, month: number): { from: string; to: string } {
  const mm = String(month).padStart(2, "0");
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return { from: `${year}-${mm}-01`, to: `${year}-${mm}-${lastDay}` };
}

// The database does the adding, so the step never holds thousands of order rows.
export async function monthTotals(client: Client, orgId: string, year: number, month: number): Promise<MonthTotals> {
  const range = monthRange(year, month);
  const products = await summarize(client, orgId, "product", range, MAX_GROUPS);
  const customers = await summarize(client, orgId, "customer", range, MAX_GROUPS);
  return {
    month: range.from.slice(0, 7),
    orders: products.totals.orders,
    revenue: products.totals.revenue,
    products: products.groups.map((g) => ({ name: String(g.product), revenue: Number(g.revenue) })),
    customers: customers.groups.map((g) => ({ name: `${g.customer} (${g.city})`, revenue: Number(g.revenue) })),
  };
}

const money = (value: number) => Math.round(value * 100) / 100;

function topOf(lists: Ranked[][]): Ranked[] {
  const sums = new Map<string, number>();
  for (const { name, revenue } of lists.flat()) sums.set(name, (sums.get(name) ?? 0) + revenue);
  return [...sums]
    .map(([name, revenue]) => ({ name, revenue: money(revenue) }))
    .sort((a, b) => b.revenue - a.revenue || a.name.localeCompare(b.name))
    .slice(0, TOP);
}

export function addUp(months: MonthTotals[]): ReportTotals {
  return {
    orders: months.reduce((sum, m) => sum + m.orders, 0),
    revenue: money(months.reduce((sum, m) => sum + m.revenue, 0)),
    months: months.map(({ month, orders, revenue }) => ({ month, orders, revenue })),
    products: topOf(months.map((m) => m.products)),
    customers: topOf(months.map((m) => m.customers)),
  };
}

export async function createReport(client: Client, orgId: string, userId: string, reportId: string, year: number, toYear = year): Promise<void> {
  await client.query("INSERT INTO sales_reports (org_id, report_id, user_id, year, to_year) VALUES ($1, $2, $3, $4, $5)", [
    orgId,
    reportId,
    userId,
    year,
    toYear === year ? null : toYear,
  ]);
}

export async function findReport(client: Client, orgId: string, reportId: string) {
  const { rows } = await client.query<{
    user_id: string;
    year: number;
    to_year: number | null;
    status: ReportStatus;
    current_step: string;
    totals: ReportTotals | null;
    reason: string | null;
    created_at: Date;
    decided_at: Date | null;
  }>("SELECT user_id, year, to_year, status, current_step, totals, reason, created_at, decided_at FROM sales_reports WHERE org_id = $1 AND report_id = $2", [orgId, reportId]);
  return rows[0] ?? null;
}

export async function markStep(client: Client, orgId: string, reportId: string, step: string): Promise<void> {
  await client.query("UPDATE sales_reports SET current_step = $3 WHERE org_id = $1 AND report_id = $2 AND status = 'building'", [orgId, reportId, step]);
}

// A big report stops here until the person who asked says to go on.
export async function askToConfirm(client: Client, orgId: string, reportId: string, size: string): Promise<void> {
  await client.query(
    `UPDATE sales_reports SET status = 'awaiting_confirmation', current_step = $3
      WHERE org_id = $1 AND report_id = $2 AND status = 'building'`,
    [orgId, reportId, size],
  );
}

export async function goOn(client: Client, orgId: string, reportId: string): Promise<void> {
  await client.query(
    `UPDATE sales_reports SET status = 'building', current_step = 'confirmed'
      WHERE org_id = $1 AND report_id = $2 AND status = 'awaiting_confirmation'`,
    [orgId, reportId],
  );
}

// Each change below names the status it starts from. Run twice, the second run matches no row.
export async function saveTotals(client: Client, orgId: string, reportId: string, totals: ReportTotals): Promise<void> {
  await client.query(
    `UPDATE sales_reports SET totals = $3, status = 'awaiting_approval', current_step = 'waiting for approval'
      WHERE org_id = $1 AND report_id = $2 AND status = 'building'`,
    [orgId, reportId, JSON.stringify(totals)],
  );
}

export async function closeReport(
  client: Client,
  orgId: string,
  reportId: string,
  status: "published" | "expired" | "refused" | "failed" | "cancelled",
  reason: string | null,
  approvedBy: string | null = null,
): Promise<void> {
  await client.query(
    `UPDATE sales_reports SET status = $3, reason = $4, approved_by = $5, decided_at = now(), current_step = 'done'
      WHERE org_id = $1 AND report_id = $2 AND status IN ('awaiting_confirmation', 'building', 'awaiting_approval')`,
    [orgId, reportId, status, reason, approvedBy],
  );
}

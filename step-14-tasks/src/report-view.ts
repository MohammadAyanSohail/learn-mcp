import { z } from "zod";
import type { Role } from "./identity";
import type { findReport, ReportTotals } from "./reports";

// How a report is shown, and to whom. get_report_status and tasks/get both use this, so the two
// ways of asking can never disagree.

export type ReportRow = NonNullable<Awaited<ReturnType<typeof findReport>>>;

// One answer for "another company's", "not yours" and "doesn't exist", so IDs can't be probed.
export const NOT_FOUND = "You have no report with that ID. Use the reportId that start_sales_report returned.";

const ranked = z.array(z.object({ name: z.string(), revenue: z.number() }));

export const statusSchema = z.object({
  reportId: z.string(),
  year: z.number().int(),
  toYear: z.number().int().describe("The last year covered. The same as year for a one-year report."),
  status: z.enum(["awaiting_confirmation", "building", "awaiting_approval", "published", "expired", "refused", "failed", "cancelled"]),
  currentStep: z.string(),
  finished: z.boolean(),
  reason: z.string().nullable(),
  summary: z
    .object({
      orders: z.number().int(),
      revenue: z.number(),
      bestMonth: z.string().nullable(),
      topProducts: ranked,
      topCustomers: ranked,
    })
    .nullable()
    .describe("Null until the report is published. A company admin also sees it while it waits for approval."),
});

function summaryOf(totals: ReportTotals) {
  const best = [...totals.months].sort((a, b) => b.revenue - a.revenue)[0];
  return {
    orders: totals.orders,
    revenue: totals.revenue,
    bestMonth: best && best.revenue > 0 ? best.month : null,
    topProducts: totals.products.slice(0, 3),
    topCustomers: totals.customers.slice(0, 3),
  };
}

// The person who started it, or a company admin.
export function visibleTo(row: ReportRow, userId: string, role: Role): boolean {
  return row.user_id === userId || role === "admin";
}

export function reportView(reportId: string, row: ReportRow, role: Role) {
  const mayRead = row.status === "published" || (row.status === "awaiting_approval" && role === "admin");
  const summary = mayRead && row.totals ? summaryOf(row.totals) : null;
  const finished = !["awaiting_confirmation", "building", "awaiting_approval"].includes(row.status);
  const toYear = row.to_year ?? row.year;
  const period = toYear === row.year ? `${row.year}` : `${row.year} to ${toYear}`;
  const list = (rows: { name: string; revenue: number }[]) => rows.map((r) => `${r.name} (Rs ${r.revenue})`).join(", ") || "none";
  const text =
    `Report ${reportId} for ${period}: ${row.status}, step: ${row.current_step}.` +
    (row.reason ? `\n${row.reason}` : "") +
    (summary
      ? `\n${summary.orders} orders, Rs ${summary.revenue} in total. Best month: ${summary.bestMonth ?? "none"}.` +
        `\nTop products: ${list(summary.topProducts)}\nTop customers: ${list(summary.topCustomers)}`
      : "");
  return { text, data: { reportId, year: row.year, toYear, status: row.status, currentStep: row.current_step, finished, reason: row.reason, summary } };
}

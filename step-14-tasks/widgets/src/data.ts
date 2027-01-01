// The shapes the tools answer with (the same as each tool's outputSchema in src/server.ts), and small
// helpers. The data comes from outside the widget, so each shape is checked before it is drawn.

export type Order = { orderNumber: string; orderDate: string; customer: string; city: string; lines: number; total: number };
// totalOrders can be missing from the first result: a host may hand the screen only the fields it
// knew about when it connected. The screen then asks for it itself.
export type OrdersData = { orders: Order[]; nextCursor: string | null; totalOrders?: number };

export type SummaryData = {
	groupBy: "month" | "product" | "customer";
	groups: Record<string, string | number | null>[];
	totals: { orders: number; revenue: number };
	truncated: boolean;
};

export type FormData = {
	customers: { name: string; city: string }[];
	products: { name: string; price: number }[];
	truncated: boolean;
};

type Ranked = { name: string; revenue: number };

export type ReportData = {
	reportId: string;
	year: number;
	toYear: number;
	status: "awaiting_confirmation" | "building" | "awaiting_approval" | "published" | "expired" | "refused" | "failed" | "cancelled";
	currentStep: string;
	finished: boolean;
	reason: string | null;
	summary: { orders: number; revenue: number; bestMonth: string | null; topProducts: Ranked[]; topCustomers: Ranked[] } | null;
};
// What start_sales_report answers (reportId), or the task handle from generate_sales_report (taskId).
export type ReportHandle = { reportId: string } | { taskId: string };

export type CreatedOrder = { orderNumber: string; customer: string; total: number; replayed: boolean };

type Fields = Record<string, unknown>;
const object = (value: unknown): Fields | null => (typeof value === "object" && value !== null ? (value as Fields) : null);

export const isOrders = (value: unknown): value is OrdersData => Array.isArray(object(value)?.orders);
export const isSummary = (value: unknown): value is SummaryData => Array.isArray(object(value)?.groups) && object(object(value)?.totals) !== null;
export const isForm = (value: unknown): value is FormData => Array.isArray(object(value)?.customers) && Array.isArray(object(value)?.products);
export const isCreated = (value: unknown): value is CreatedOrder => typeof object(value)?.orderNumber === "string";

export const isReport = (value: unknown): value is ReportData => typeof object(value)?.reportId === "string" && typeof object(value)?.status === "string";
export const isReportHandle = (value: unknown): value is ReportHandle => typeof object(value)?.reportId === "string" || typeof object(value)?.taskId === "string";

export const money = (amount: number) => `Rs ${amount.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;

// The text part of a tool result, used to show a tool's own error message.
export const textOf = (result: { content?: { type: string; text?: string }[] }) =>
	result.content?.map((c) => (c.type === "text" ? c.text : "")).join(" ").trim() || "Something went wrong.";

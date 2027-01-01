import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { isForm, isOrders, isReport, isReportHandle, isSummary, textOf, type Order, type ReportData } from "../src/data";
import { checkOrder, estimate } from "../src/order";
import { OrderForm } from "../src/OrderForm";
import { OrdersTable } from "../src/OrdersTable";
import { SalesChart } from "../src/SalesChart";
import { progressOf, TaskStatus } from "../src/TaskStatus";

// The screens on their own, with sample data: no chat app, server or database needed.

const order: Order = { orderNumber: "SO-1001", orderDate: "2026-12-01", customer: '<img src=x onerror="alert(1)">', city: "Lahore", lines: 2, total: 1234.5 };
const table = (orders: Order[], hasNext = false, page = 1, first = 1) =>
	renderToStaticMarkup(<OrdersTable orders={orders} page={page} pageCount={18} first={first} total={360} hasNext={hasNext} busy={false} problem={null} onPrevious={() => {}} onNext={() => {}} />);

describe("orders table", () => {
	it("draws a hostile name as text, never as HTML", () => {
		const html = table([order]);
		expect(html).not.toContain("<img");
		expect(html).toContain("&lt;img");
		expect(html).toContain("Rs 1,234.5");
	});
	it("says which orders of how many are shown, and offers to turn the page only when there is one", () => {
		const second = table([order], true, 2, 21).replaceAll("<!-- -->", "");
		expect(second).toContain("Orders 21 to 21 of 360");
		expect(second).toContain("Previous");
		expect(second).toContain("Page 2 of 18");
		expect(table([order])).not.toContain("Previous");
		expect(table([])).toContain("No orders match");
	});
});

describe("orders table without a total", () => {
	it("leaves the total out instead of showing a broken number", () => {
		const html = renderToStaticMarkup(<OrdersTable orders={[order]} page={1} first={1} hasNext busy={false} problem={null} onPrevious={() => {}} onNext={() => {}} />).replaceAll("<!-- -->", "");
		expect(html).toContain("Page 1");
		expect(html).not.toMatch(/NaN|undefined| of /);
	});
});

describe("sales chart", () => {
	it("writes every number out and scales bars to the largest", () => {
		const html = renderToStaticMarkup(
			<SalesChart data={{ groupBy: "month", groups: [{ month: "2026-01", revenue: 50 }, { month: "2026-02", revenue: 100 }], totals: { orders: 3, revenue: 150 }, truncated: true }} />,
		);
		expect(html).toContain("width:50%");
		expect(html).toContain("width:100%");
		expect(html).toContain("Rs 150");
		expect(html).toContain("Only 2 groups");
	});
	it("says when there are no sales", () => {
		expect(renderToStaticMarkup(<SalesChart data={{ groupBy: "month", groups: [], totals: { orders: 0, revenue: 0 }, truncated: false }} />)).toContain("No sales");
	});
});

describe("order form", () => {
	const data = { customers: [{ name: "Lahore Mart", city: "Lahore" }], products: [{ name: "Tea", price: 100 }], truncated: false };
	it("labels its fields", () => {
		const html = renderToStaticMarkup(<OrderForm data={data} submit={async () => { throw new Error("not called"); }} />);
		for (const label of ["Customer", "Product 1", "Quantity", "Review order"]) expect(html).toContain(label);
	});
	it("checks the order before it can be reviewed", () => {
		expect(checkOrder("", [{ product: "Tea", quantity: "1" }])).toHaveProperty("problem");
		expect(checkOrder("Lahore Mart", [{ product: "", quantity: "1" }])).toHaveProperty("problem");
		for (const quantity of ["0", "1.5", "1001", ""]) expect(checkOrder("Lahore Mart", [{ product: "Tea", quantity }])).toHaveProperty("problem");
		expect(checkOrder("Lahore Mart", [{ product: "Tea", quantity: "1" }, { product: "Tea", quantity: "2" }])).toHaveProperty("problem");
		expect(checkOrder("Lahore Mart", [{ product: "Tea", quantity: "3" }])).toEqual({ lines: [{ product: "Tea", quantity: 3 }] });
		expect(estimate(data.products, [{ product: "Tea", quantity: 3 }])).toBe(300);
	});
});

describe("reading results", () => {
	it("refuses a result with the wrong shape", () => {
		for (const check of [isOrders, isSummary, isForm]) {
			expect(check(undefined)).toBe(false);
			expect(check({})).toBe(false);
		}
		expect(textOf({ content: [{ type: "text", text: "403 Forbidden" }] })).toBe("403 Forbidden");
	});
});

describe("report status", () => {
	const base: ReportData = { reportId: "r", year: 2025, toYear: 2026, status: "building", currentStep: "adding up month 13 of 24", finished: false, reason: null, summary: null };
	const draw = (report: ReportData) => renderToStaticMarkup(<TaskStatus report={report} problem={null} onCheck={() => {}} />).replaceAll("<!-- -->", "");
	it("shows how far the work has got", () => {
		expect(progressOf("queued")).toBeNull();
		const html = draw(base);
		expect(html).toContain("2025 to 2026");
		expect(html).toContain("Month 13 of 24");
		expect(html).toContain("Check now");
	});
	it("shows the finished report, with names drawn as text", () => {
		const html = draw({ ...base, status: "published", finished: true, summary: { orders: 2, revenue: 100, bestMonth: "2026-01", topProducts: [{ name: "<img src=x>", revenue: 100 }], topCustomers: [] } });
		expect(html).toContain("Report ready");
		expect(html).toContain("&lt;img");
		expect(html).not.toContain("Check now");
	});
	it("reads a report ID or a task handle", () => {
		expect(isReportHandle({ taskId: "t" })).toBe(true);
		expect(isReportHandle({ reportId: "r" })).toBe(true);
		expect(isReport({ reportId: "r" })).toBe(false);
		expect(isReportHandle({})).toBe(false);
	});
});

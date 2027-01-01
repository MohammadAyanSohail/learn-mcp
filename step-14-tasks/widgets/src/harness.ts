// A pretend chat app for trying the screens with sample data (npm run preview:widgets). It uses the
// SDK's host side (AppBridge) and the same kind of sandbox a real host does. Nothing is deployed and
// no database is touched. Address options: ?w=orders|chart|form&state=ok|empty|error&theme=light|dark
import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge";
import chartHtml from "../dist/chart.html?raw";
import formHtml from "../dist/form.html?raw";
import ordersHtml from "../dist/orders.html?raw";
import reportHtml from "../dist/report.html?raw";

const options = new URLSearchParams(location.search);
const widget = (options.get("w") ?? "orders") as "orders" | "chart" | "form" | "report";
const state = options.get("state") ?? "ok";
const theme = options.get("theme") === "dark" ? "dark" : "light";
document.body.className = theme;

const order = (n: number, customer: string) => ({ orderNumber: `SO-${1000 + n}`, orderDate: "2026-12-01", customer, city: "Lahore", lines: 2, total: n * 1250.5 });

const published = {
  reportId: "r-1", year: 2025, toYear: 2026, status: "published", currentStep: "done", finished: true, reason: null,
  summary: { orders: 42, revenue: 395000, bestMonth: "2026-11", topProducts: [{ name: "Cooking Oil 5L", revenue: 210000 }], topCustomers: [{ name: "Lahore Mart (Lahore)", revenue: 150000 }] },
};
const building = { ...published, status: "building", currentStep: "adding up month 13 of 24", finished: false, summary: null };

const samples = {
  report: { ok: building, empty: { taskId: "r-1" } },
  orders: {
    ok: { orders: [order(3, "Lahore Mart"), order(2, "<b>Not bold</b>"), order(1, "Karachi Foods")], nextCursor: "page-2", totalOrders: 4 },
    empty: { orders: [], nextCursor: null, totalOrders: 0 },
  },
  chart: {
    ok: { groupBy: "month", groups: [{ month: "2026-10", revenue: 120000 }, { month: "2026-11", revenue: 185000 }, { month: "2026-12", revenue: 90000 }], totals: { orders: 42, revenue: 395000 }, truncated: false },
    empty: { groupBy: "month", groups: [], totals: { orders: 0, revenue: 0 }, truncated: false },
  },
  form: {
    ok: { customers: [{ name: "Lahore Mart", city: "Lahore" }], products: [{ name: "Cooking Oil 5L", price: 2900 }, { name: "Green Tea", price: 640 }], truncated: false },
    empty: { customers: [], products: [], truncated: false },
  },
};

const log = (line: string) => (document.getElementById("log")!.textContent += line + "\n");

const links = document.getElementById("links")!;
for (const w of ["orders", "chart", "form", "report"]) {
  for (const [s, t] of [["ok", "light"], ["ok", "dark"], ["empty", "light"], ["error", "light"]]) {
    const link = document.createElement("a");
    link.href = `?w=${w}&state=${s}&theme=${t}`;
    link.textContent = `${w} ${s === "ok" ? t : s}`;
    links.append(link);
  }
}

const frame = document.getElementById("frame") as HTMLIFrameElement;
const bridge = new AppBridge(null, { name: "widget-test-host", version: "1.0.0" }, { serverTools: {}, updateModelContext: { text: {} } }, { hostContext: { theme } });

bridge.oninitialized = () => {
  bridge.sendToolInput({ arguments: {} });
  if (state === "error") bridge.sendToolResult({ isError: true, content: [{ type: "text", text: "403 Forbidden: a sample error message." }] });
  else {
    const data: Record<string, unknown> = { ...samples[widget][state === "empty" ? "empty" : "ok"] };
    // A host that drops a field it did not know about when it connected.
    if (state === "nototal") delete data.totalOrders;
    bridge.sendToolResult({ content: [{ type: "text", text: "sample" }], structuredContent: data });
  }
};
// What the server would answer when a button in the widget calls a tool.
bridge.oncalltool = async (params) => {
  log(`widget called ${params.name} ${JSON.stringify(params.arguments)}`);
  const data = params.name === "get_report_status" ? published : params.name === "list_orders" ? { orders: [order(0, "Indus Traders")], nextCursor: null, totalOrders: 4 } : { orderNumber: "SO-9999", customer: "Lahore Mart", total: 5800, replayed: false };
  return { content: [{ type: "text", text: "sample" }], structuredContent: data };
};
bridge.onupdatemodelcontext = async (params) => {
  log(`widget told the model: ${JSON.stringify(params.content)}`);
  return {};
};
bridge.onsizechange = ({ height }) => {
  if (height) frame.style.height = `${height + 2}px`;
};

await bridge.connect(new PostMessageTransport(frame.contentWindow!, frame.contentWindow!));
frame.srcdoc = { orders: ordersHtml, chart: chartHtml, form: formHtml, report: reportHtml }[widget];

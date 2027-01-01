import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
// Each file is one screen with its script and styles inside (npm run build:widgets makes them).
import chartHtml from "../widgets/dist/chart.html?raw";
import formHtml from "../widgets/dist/form.html?raw";
import ordersHtml from "../widgets/dist/orders.html?raw";
import reportHtml from "../widgets/dist/report.html?raw";

// The screens. A tool points at one of these addresses; the host fetches it and draws it in a
// sandbox. The HTML holds no company data (that arrives with each tool result), so it is the same
// for everyone.
export const WIDGETS = {
  orders: { uri: "ui://widgets/orders-table.html", name: "Orders table", html: ordersHtml },
  chart: { uri: "ui://widgets/sales-chart.html", name: "Sales chart", html: chartHtml },
  form: { uri: "ui://widgets/order-form.html", name: "Order form", html: formHtml },
  report: { uri: "ui://widgets/task-status.html", name: "Report status", html: reportHtml },
};

export function registerWidgets(server: McpServer): void {
  for (const { uri, name, html } of Object.values(WIDGETS)) {
    // No csp entry on purpose: the screen may load and call nothing outside itself.
    registerAppResource(server, name, uri, {}, async () => ({
      contents: [{ uri, mimeType: RESOURCE_MIME_TYPE, text: html, _meta: { ui: { prefersBorder: true } } }],
    }));
  }
}

import { beforeAll, describe, expect, it } from "vitest";
import { mcpPost, reply, signUp, tokenFor } from "./helpers";

// How the screens are offered over MCP. It needs sign-in (D1) but no business data.

const SCREENS = {
  list_orders: "ui://widgets/orders-table.html",
  get_sales_summary: "ui://widgets/sales-chart.html",
  open_order_form: "ui://widgets/order-form.html",
  start_sales_report: "ui://widgets/task-status.html",
  generate_sales_report: "ui://widgets/task-status.html",
  get_report_status: "ui://widgets/task-status.html",
};

let token: string;
beforeAll(async () => {
  token = await tokenFor(await signUp("widgets@example.com"));
});

const rpc = async (method: string, params: Record<string, unknown> = {}) => (await reply(await mcpPost(token, method, params))).result;

describe("screens over MCP", () => {
  it("links each screen tool to its resource, and no other tool to any", async () => {
    const { tools } = await rpc("tools/list");
    const linked = Object.fromEntries(
      tools.filter((t: { _meta?: { ui?: unknown } }) => t._meta?.ui).map((t: { name: string; _meta: { ui: { resourceUri: string } } }) => [t.name, t._meta.ui.resourceUri]),
    );
    expect(linked).toEqual(SCREENS);
  });

  it("serves each screen as a self-contained MCP App page that may reach nothing outside", async () => {
    for (const uri of new Set(Object.values(SCREENS))) {
      const [page] = (await rpc("resources/read", { uri })).contents;
      expect(page.mimeType).toBe("text/html;profile=mcp-app");
      expect(page.text).toContain('<div id="root">');
      expect(page.text).not.toMatch(/<(script|link|img)\b[^>]*\b(src|href)=["'](https?:)?\/\//);
      expect(page._meta?.ui?.csp).toBeUndefined();
    }
  });

  it("gives the form tool no input that could name a company", async () => {
    const { tools } = await rpc("tools/list");
    const form = tools.find((t: { name: string }) => t.name === "open_order_form");
    expect(Object.keys(form.inputSchema.properties ?? {})).toEqual([]);
  });

  it("refuses to hand out a screen without a token", async () => {
    expect((await mcpPost(null, "resources/read", { uri: SCREENS.list_orders })).status).toBe(401);
  });
});

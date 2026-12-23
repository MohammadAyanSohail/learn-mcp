import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../scripts/seed-company";
import { QUESTION_NAMES } from "../src/sales";
import { asOwner, mcpPost, reply, signUp, tokenFor } from "./helpers";

// The three read-only sales tools, called through the real MCP endpoint against this run's own
// database. Acme gets a copy of the demo data; Globex has none, so it must see nothing of Acme's.

async function call(token: string, name: string, args: Record<string, unknown> = {}) {
  return (await reply(await mcpPost(token, "tools/call", { name, arguments: args }))).result;
}

let acme: string;
let globex: string;

beforeAll(async () => {
  const a = await signUp("sales-acme@example.com");
  const g = await signUp("sales-globex@example.com");
  await seedCompany(asOwner.HYPERDRIVE.connectionString, a.orgId, () => {});
  acme = await tokenFor(a);
  globex = await tokenFor(g);
});

describe("describe_schema", () => {
  it("lists the five tables with their keys and the caller's row counts", async () => {
    const { structuredContent } = await call(acme, "describe_schema");
    const byName = Object.fromEntries(structuredContent.tables.map((t: { table: string }) => [t.table, t]));
    expect(Object.keys(byName)).toEqual(["categories", "products", "customers", "orders", "order_items"]);
    expect(byName.order_items.primaryKey).toEqual(["org_id", "order_id", "line_no"]);
    expect(byName.order_items.foreignKeys).toContainEqual({ columns: ["org_id", "product_id"], references: "products" });
    expect(byName.orders.rowsInYourCompany).toBe(360);
  });
});

describe("answer_business_question", () => {
  it("answers every named question without an error", async () => {
    for (const question of QUESTION_NAMES) {
      const result = await call(acme, "answer_business_question", { question });
      expect(result.isError, question).toBeFalsy();
      expect(result.structuredContent.question).toBe(question);
    }
  });

  it("agrees with the spreadsheet on total revenue", async () => {
    const { structuredContent } = await call(acme, "answer_business_question", { question: "average_order_value" });
    expect(structuredContent.rows[0].orders).toBe(360);
    const monthly = (await call(acme, "answer_business_question", { question: "monthly_revenue" })).structuredContent.rows;
    expect(monthly).toHaveLength(12);
    const sum = monthly.reduce((total: number, r: { revenue: number }) => total + r.revenue, 0);
    expect(sum).toBeCloseTo(structuredContent.rows[0].revenue, 2);
  });

  it("respects the limit and finds the July price rise", async () => {
    expect((await call(acme, "answer_business_question", { question: "top_products", limit: 3 })).structuredContent.rows).toHaveLength(3);
    const prices = (await call(acme, "answer_business_question", { question: "price_changes" })).structuredContent.rows;
    expect(prices).toContainEqual({ product: "Black Tea 950g", lowest_paid: 1850, highest_paid: 1942.5, list_price: 1942.5 });
  });

  it("refuses a question that is not on the list, and never runs SQL", async () => {
    const result = await call(acme, "answer_business_question", { question: "SELECT * FROM customers" });
    expect(result.isError).toBe(true);
  });
});

describe("compare_designs", () => {
  it("shows the customer with two cities in the spreadsheet and one in the normalized tables", async () => {
    const { structuredContent } = await call(acme, "compare_designs", { comparison: "customer_cities" });
    expect(structuredContent.onlyInFlat).toContainEqual({ customer: "Karachi Foods", city: "Hyderabad / Karachi", cities: 2 });
    expect(structuredContent.onlyInNormalized).toContainEqual({ customer: "Karachi Foods", city: "Karachi", cities: 1 });
    expect(structuredContent.anomaly).toMatch(/Update anomaly/);
  });

  it("counts the multi-product cells as extra products in the spreadsheet", async () => {
    const { structuredContent } = await call(acme, "compare_designs", { comparison: "product_catalogue" });
    expect(structuredContent.flat[0]).toEqual({ products: 23, cells_holding_a_list: 8 });
    expect(structuredContent.normalized[0]).toEqual({ products: 15, cells_holding_a_list: 0 });
  });
});

describe("tenant isolation", () => {
  it("shows another company none of Acme's sales", async () => {
    const schema = (await call(globex, "describe_schema")).structuredContent.tables;
    expect(schema.every((t: { rowsInYourCompany: number }) => t.rowsInYourCompany === 0)).toBe(true);
    for (const question of QUESTION_NAMES) {
      const result = await call(globex, "answer_business_question", { question, limit: 20 });
      const rows = result.structuredContent.rows;
      // Aggregates over no rows still return one row of zeros or nulls; everything else is empty.
      if (question === "average_order_value") expect(rows).toEqual([{ orders: 0, revenue: null, average_order_value: null }]);
      else expect(rows, question).toEqual([]);
      expect(JSON.stringify(result)).not.toContain("Karachi Foods");
    }
    const compared = (await call(globex, "compare_designs", { comparison: "customer_cities" })).structuredContent;
    expect(compared.flat).toEqual([]);
    expect(compared.normalized).toEqual([]);
  });
});

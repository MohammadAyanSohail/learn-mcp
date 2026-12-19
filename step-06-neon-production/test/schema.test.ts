import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { withClient } from "../src/db";
import { asOwner } from "./helpers";

// These run against this test run's own database, with every migration applied. Changes are made
// inside a transaction that is rolled back, so the tests do not affect each other.
async function inRollback<T>(work: (q: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>) => Promise<T>): Promise<T> {
  return withClient(asOwner, async (client) => {
    await client.query("BEGIN");
    try {
      return await work((sql, params) => client.query(sql, params));
    } finally {
      await client.query("ROLLBACK");
    }
  });
}

const one = async (sql: string) => withClient(asOwner, async (c) => (await c.query(sql)).rows[0]);

describe("the normalized demo data", () => {
  it("moves every order line out of the spreadsheet, splitting the multi-product cells", async () => {
    const counts = await one(`SELECT (SELECT count(*) FROM staging.flat_sales WHERE org_id = 'demo')::int AS flat,
      (SELECT count(*) FROM staging.flat_sales WHERE org_id = 'demo' AND product_name LIKE '%,%')::int AS lists,
      (SELECT count(*) FROM order_items WHERE org_id = 'demo')::int AS items,
      (SELECT count(*) FROM orders WHERE org_id = 'demo')::int AS orders`);
    expect(counts).toEqual({ flat: 720, lists: 8, items: 729, orders: 360 });
  });

  it("keeps the same revenue in both designs", async () => {
    const r = await one(`SELECT
      (SELECT sum(quantity * unit_price) FROM order_items WHERE org_id = 'demo') AS normalized,
      (SELECT sum(quantity * unit_price) FROM staging.order_lines_1nf WHERE org_id = 'demo') AS first_nf`);
    expect(r.normalized).toBe(r.first_nf);
  });

  it("stores each customer's city once, choosing the city most of its orders showed", async () => {
    expect((await one(`SELECT city FROM customers WHERE org_id = 'demo' AND name = 'Karachi Foods'`)).city).toBe("Karachi");
  });
});

describe("the anomalies are gone", () => {
  it("lets a new product be added before anyone orders it (insert anomaly)", async () => {
    await inRollback(async (q) => {
      await q(`INSERT INTO products (org_id, product_id, category_id, name, list_price)
               SELECT 'demo', 100, category_id, 'Green Tea 200g', 690 FROM categories WHERE org_id = 'demo' AND name = 'Beverages'`);
      expect((await q(`SELECT count(*)::int AS n FROM products WHERE org_id = 'demo' AND name = 'Green Tea 200g'`)).rows[0].n).toBe(1);
    });
  });

  it("refuses to delete a customer who still has orders, instead of silently losing them (delete anomaly)", async () => {
    await expect(inRollback((q) => q(`DELETE FROM customers WHERE org_id = 'demo' AND name = 'Capital Grocers'`))).rejects.toThrow(
      /foreign key/,
    );
  });
});

describe("company boundaries in the keys", () => {
  it("refuses an order line that points at another company's product", async () => {
    await expect(
      inRollback(async (q) => {
        await q(`INSERT INTO categories (org_id, category_id, name) VALUES ('other-co', 1, 'Spices')`);
        await q(`INSERT INTO products (org_id, product_id, category_id, name, list_price) VALUES ('other-co', 900, 1, 'Saffron 1g', 1500)`);
        // demo's order 1, but product 900 exists only in other-co: the (org_id, product_id) foreign key refuses it.
        await q(`INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ('demo', 1, 9, 900, 1, 1500)`);
      }),
    ).rejects.toThrow(/foreign key/);
  });

  it("refuses bad values with CHECK constraints", async () => {
    await expect(inRollback((q) => q(`UPDATE order_items SET quantity = 0 WHERE org_id = 'demo' AND order_id = 1`))).rejects.toThrow(/check/);
  });
});

describe("seed-company script", async () => {
  const { seedCompany } = await import("../scripts/seed-company");

  it("copies the demo data into another company, and a second run copies nothing", async () => {
    await seedCompany(asOwner.HYPERDRIVE.connectionString, "seed-test-co", () => {});
    await seedCompany(asOwner.HYPERDRIVE.connectionString, "seed-test-co", () => {});
    const r = await one(`SELECT
      (SELECT count(*) FROM order_items WHERE org_id = 'seed-test-co')::int AS items,
      (SELECT count(*) FROM staging.flat_sales WHERE org_id = 'seed-test-co')::int AS flat`);
    expect(r).toEqual({ items: 729, flat: 720 });
  });
});

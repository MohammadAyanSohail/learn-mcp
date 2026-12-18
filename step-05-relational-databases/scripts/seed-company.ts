// Copies the demo company's sample sales into your own company, so your signed-in account has data.
//
//   npm run db:seed -- <yourOrgId>                              on your dev branch (.dev.vars)
//   npm run db:seed -- <yourOrgId> --env-file .env.step-05      on the step-05 branch
//
// Find your company id with the whoami tool. This is a script you run, not an MCP tool, so no tool
// ever accepts a company id. Safe to run twice: rows that already exist are skipped.
import pg from "pg";

// The order matters: a row can only be copied once the row it points to exists.
const TABLES = [
  ["categories", "category_id, name"],
  ["products", "product_id, category_id, name, list_price"],
  ["customers", "customer_id, name, email, city"],
  ["orders", "order_id, order_number, customer_id, order_date"],
  ["order_items", "order_id, line_no, product_id, quantity, unit_price"],
] as const;

export async function seedCompany(connectionString: string, orgId: string, log = console.log) {
  const client = new pg.Client({ connectionString });
  client.on("error", (error) => console.error("Neon connection error", error));
  await client.connect();
  try {
    await client.query("BEGIN");
    for (const [table, columns] of TABLES) {
      // Table and column names are fixed above, never from input; the company id is a parameter.
      const { rowCount } = await client.query(
        `INSERT INTO ${table} (org_id, ${columns}) SELECT $1, ${columns} FROM ${table} WHERE org_id = 'demo' ON CONFLICT DO NOTHING`,
        [orgId],
      );
      log(`${table}: ${rowCount} row(s) copied`);
    }
    // The spreadsheet too, so compare_designs has both designs for your company.
    const { rowCount } = await client.query(
      `INSERT INTO staging.flat_sales (org_id, order_number, order_date, customer_name, customer_email, customer_city,
                                       product_name, product_category, unit_price, quantity)
       SELECT $1, order_number, order_date, customer_name, customer_email, customer_city,
              product_name, product_category, unit_price, quantity
       FROM staging.flat_sales f WHERE f.org_id = 'demo'
         AND NOT EXISTS (SELECT 1 FROM staging.flat_sales m WHERE m.org_id = $1)`,
      [orgId],
    );
    log(`staging.flat_sales: ${rowCount} row(s) copied`);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flag = args.indexOf("--env-file");
  const envFile = flag === -1 ? ".dev.vars" : args[flag + 1];
  const orgId = args.find((a, i) => !a.startsWith("--") && i !== flag + 1);
  // Better Auth ids are letters, digits, _ and -. 'demo' is the sample company itself.
  if (!orgId || !/^[A-Za-z0-9_-]{1,64}$/.test(orgId) || orgId === "demo") {
    console.error("Usage: npm run db:seed -- <yourOrgId> [--env-file .env.step-05]   (get the id from the whoami tool)");
    process.exit(1);
  }
  process.loadEnvFile(envFile);
  if (!process.env.DATABASE_URL) {
    console.error(`DATABASE_URL is not set in ${envFile}.`);
    process.exit(1);
  }
  try {
    await seedCompany(process.env.DATABASE_URL, orgId);
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}

// Copies the demo company's sample sales into your own company, so your signed-in account has data.
//
//   npm run db:seed -- <yourOrgId>                              on your dev branch (.dev.vars)
//   npm run db:seed -- <yourOrgId> --env-file .env.step-12      on the step-12 branch
//
// Find your company id with the whoami tool. This is a script you run, not an MCP tool, so no tool
// ever accepts a company id. Safe to run twice: rows that already exist are skipped.
import pg from "pg";

// The order matters: a row can only be copied once the row it points to exists.
const TABLES = [
  ["categories", "category_id, name"],
  ["products", "product_id, category_id, name, list_price, description"],
  ["customers", "customer_id, name, email, city"],
  ["orders", "order_id, order_number, customer_id, order_date"],
  ["order_items", "order_id, line_no, product_id, quantity, unit_price"],
] as const;

const FLAT_COLUMNS =
  "order_number, order_date, customer_name, customer_email, customer_city, product_name, product_category, unit_price, quantity";

// Row-level security (0007) applies to this script too: it sets the company exactly as forTenant
// does, with set_config(..., true) inside the transaction. Copying from 'demo' to your company
// crosses two companies, so it does that in two halves: read as 'demo', then write as you.
// (The Neon owner role has BYPASSRLS and would skip the policies, but the script doesn't rely on it.)
async function asCompany(client: pg.Client, orgId: string) {
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
}

export async function seedCompany(connectionString: string, orgId: string, log = console.log) {
  // Keep dates (type 1082) as the text Postgres sends, such as "2026-03-14". Turned into a JS Date,
  // they would be midnight in this computer's time zone and could shift a day on the way back.
  const types = { getTypeParser: ((oid: number, format?: "text" | "binary") => (oid === 1082 ? (v: string) => v : pg.types.getTypeParser(oid, format))) as typeof pg.types.getTypeParser };
  const client = new pg.Client({ connectionString, types });
  client.on("error", (error) => console.error("Neon connection error", error.message));
  await client.connect();
  try {
    await client.query("BEGIN");
    for (const [table, columns] of TABLES) {
      // Table and column names are fixed above, never from input; the company id is a parameter.
      await asCompany(client, "demo");
      const { rows } = await client.query(`SELECT ${columns} FROM ${table} WHERE org_id = 'demo'`);
      await asCompany(client, orgId);
      const { rowCount } = await client.query(
        `INSERT INTO ${table} (org_id, ${columns})
         SELECT $1, ${columns} FROM json_populate_recordset(NULL::${table}, $2::json) ON CONFLICT DO NOTHING`,
        [orgId, JSON.stringify(rows)],
      );
      log(`${table}: ${rowCount} row(s) copied`);
    }
    // The spreadsheet too, so compare_designs has both designs for your company (once only).
    await asCompany(client, orgId);
    const already = await client.query("SELECT 1 FROM staging.flat_sales WHERE org_id = $1 LIMIT 1", [orgId]);
    let copied = 0;
    if (!already.rowCount) {
      await asCompany(client, "demo");
      const { rows } = await client.query(`SELECT ${FLAT_COLUMNS} FROM staging.flat_sales WHERE org_id = 'demo'`);
      await asCompany(client, orgId);
      const result = await client.query(
        `INSERT INTO staging.flat_sales (org_id, ${FLAT_COLUMNS})
         SELECT $1, ${FLAT_COLUMNS} FROM json_populate_recordset(NULL::staging.flat_sales, $2::json)`,
        [orgId, JSON.stringify(rows)],
      );
      copied = result.rowCount ?? 0;
    }
    log(`staging.flat_sales: ${copied} row(s) copied`);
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
    console.error("Usage: npm run db:seed -- <yourOrgId> [--env-file .env.step-12]   (get the id from the whoami tool)");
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

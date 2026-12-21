import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { withClient } from "../src/db";

// The connector role is the Worker's only way into Neon, so its powers are tested, not trusted.
// A role made in the Neon console instead of migration 0005 gets BYPASSRLS, and these tests fail.
const BUSINESS_TABLES = ["categories", "products", "customers", "orders", "order_items"];
// Off limits entirely. compare_designs reads staging.flat_sales, so that one table is SELECT only (below).
const OFF_LIMITS = ["public.schema_migrations", "staging.order_lines_1nf", "staging.orders_2nf", "staging.order_lines_2nf"];

const one = async (sql: string, params: unknown[] = []) => withClient(env, async (c) => (await c.query(sql, params)).rows[0]);

describe("the app_connector role", () => {
  it("exists, can log in, and has no superuser, role-creating or RLS-bypassing power", async () => {
    const role = await one("SELECT rolcanlogin, rolsuper, rolcreaterole, rolcreatedb, rolbypassrls FROM pg_roles WHERE rolname = 'app_connector'");
    expect(role).toEqual({ rolcanlogin: true, rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolbypassrls: false });
  });

  it("is not a member of any role, so it can't inherit powers (such as neon_superuser's)", async () => {
    const { count } = await one("SELECT count(*)::int AS count FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = 'app_connector'");
    expect(count).toBe(0);
  });

  it.each(BUSINESS_TABLES)("can read and write rows of %s, but not TRUNCATE it", async (table) => {
    const p = await one(
      `SELECT has_table_privilege('app_connector', $1, 'SELECT') AS select, has_table_privilege('app_connector', $1, 'INSERT') AS insert,
              has_table_privilege('app_connector', $1, 'UPDATE') AS update, has_table_privilege('app_connector', $1, 'DELETE') AS delete,
              has_table_privilege('app_connector', $1, 'TRUNCATE') AS truncate`,
      [`public.${table}`],
    );
    expect(p).toEqual({ select: true, insert: true, update: true, delete: true, truncate: false });
  });

  it.each(OFF_LIMITS)("can't touch %s at all", async (table) => {
    const { any } = await one(`SELECT has_table_privilege('app_connector', $1, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE') AS any`, [table]);
    expect(any).toBe(false);
  });

  it("can only read the old spreadsheet, staging.flat_sales, for compare_designs", async () => {
    const p = await one(`SELECT has_table_privilege('app_connector', 'staging.flat_sales', 'SELECT') AS select,
      has_table_privilege('app_connector', 'staging.flat_sales', 'INSERT, UPDATE, DELETE, TRUNCATE') AS write`);
    expect(p).toEqual({ select: true, write: false });
  });

  it("can't create objects in the business schema or the database, or make temporary tables", async () => {
    const p = await one(`SELECT has_schema_privilege('app_connector', 'public', 'CREATE') AS schema_create,
      has_schema_privilege('app_connector', 'staging', 'CREATE') AS staging_create,
      has_database_privilege('app_connector', current_database(), 'CREATE') AS db_create,
      has_database_privilege('app_connector', current_database(), 'TEMPORARY') AS temp`);
    expect(p).toEqual({ schema_create: false, staging_create: false, db_create: false, temp: false });
  });

  it("owns no table, so it can't ALTER or DROP one", async () => {
    const { count } = await one("SELECT count(*)::int AS count FROM pg_tables WHERE tableowner = 'app_connector'");
    expect(count).toBe(0);
  });
});

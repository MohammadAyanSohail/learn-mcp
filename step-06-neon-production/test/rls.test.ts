import { describe, expect, it } from "vitest";
import { withClient } from "../src/db";
import { asOwner } from "./helpers";

// Row-level security as the catalog describes it (migration 0007), plus the gaps from book lesson
// 19.10: the ways a query can get around a policy without breaking it.
const TABLES = ["categories", "products", "customers", "orders", "order_items", "staging.flat_sales"];
const TENANT = "(org_id = current_setting('app.tenant_id'::text, true))";

const rows = async (sql: string, params: unknown[] = []) => withClient(asOwner, async (c) => (await c.query(sql, params)).rows);

describe("row-level security on every company table", () => {
  it.each(TABLES)("%s has RLS enabled and forced, and one policy for all roles on the company", async (table) => {
    const [t] = await rows("SELECT relrowsecurity AS enabled, relforcerowsecurity AS forced FROM pg_class WHERE oid = $1::regclass", [table]);
    expect(t).toEqual({ enabled: true, forced: true });
    const policies = await rows(
      `SELECT polcmd AS command, polroles = '{0}' AS all_roles,
              pg_get_expr(polqual, polrelid) AS using, pg_get_expr(polwithcheck, polrelid) AS check
       FROM pg_policy WHERE polrelid = $1::regclass`,
      [table],
    );
    expect(policies).toEqual([{ command: "*", all_roles: true, using: TENANT, check: TENANT }]);
  });
});

describe("no way around the policies (lesson 19.10)", () => {
  it("has no SECURITY DEFINER function in our schemas (it would run with its owner's rights)", async () => {
    const found = await rows(
      `SELECT n.nspname || '.' || p.proname AS fn FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE p.prosecdef AND n.nspname IN ('public', 'staging')`,
    );
    expect(found).toEqual([]);
  });

  it("has no view that runs as its owner, and no materialized view (neither obeys the caller's policies)", async () => {
    const views = await rows(
      `SELECT c.oid::regclass::text AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname IN ('public', 'staging')
         AND (c.relkind = 'm' OR (c.relkind = 'v' AND NOT coalesce('security_invoker=true' = ANY(c.reloptions), false)))`,
    );
    expect(views).toEqual([]);
  });

  it.each(TABLES)("nobody can TRUNCATE %s (TRUNCATE ignores row-level security)", async (table) => {
    const [p] = await rows(
      `SELECT has_table_privilege(pg_get_userbyid(relowner), oid, 'TRUNCATE') AS owner,
              has_table_privilege('app_connector', oid, 'TRUNCATE') AS connector
       FROM pg_class WHERE oid = $1::regclass`,
      [table],
    );
    expect(p).toEqual({ owner: false, connector: false });
  });
});

-- 0007: Row-level security on every table that holds company data (book lessons 19.8 and 19.9).
--
-- Until now each query filtered on org_id itself. That is one lock, and one forgotten WHERE
-- leaks another company's rows. This adds a second lock inside the database: every row a query
-- reads or writes must belong to the company set for the current transaction, in app.tenant_id.
--
--   ENABLE  turns the policies on.
--   FORCE   applies them to the table's owner too (normally owners skip them). A role with
--           BYPASSRLS still skips them, which is why app_connector has NOBYPASSRLS (0005).
--   USING       which existing rows a query can see, update or delete.
--   WITH CHECK  which rows an INSERT or UPDATE may write: no row for another company.
--
-- current_setting('app.tenant_id', true) is NULL when no company was set (the true means "don't
-- raise an error"). org_id = NULL is never true, so a query outside forTenant sees nothing and
-- can write nothing: it fails closed, not open.
--
-- The policies are for all roles (no TO clause), not only app_connector: the owner's scripts are
-- held to the same rule, and scripts/seed-company.ts sets the company the same way the Worker does.

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['categories', 'products', 'customers', 'orders', 'order_items', 'staging.flat_sales'] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s FOR ALL
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
  END LOOP;
END
$$;

-- compare_designs reads the old spreadsheet (staging.flat_sales), so the Worker's role needs to
-- read that one table: read only, and now behind the same policy. Nothing else in staging.
GRANT USAGE ON SCHEMA staging TO app_connector;
GRANT SELECT ON staging.flat_sales TO app_connector;

-- TRUNCATE ignores row-level security: it would empty every company's rows at once. app_connector
-- never had it (0005); take it from the owner too, so a slip in a script can't do it either.
-- (An owner could grant it back to itself on purpose; that is a decision, not an accident.)
REVOKE TRUNCATE ON categories, products, customers, orders, order_items, staging.flat_sales FROM CURRENT_USER;

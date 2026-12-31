-- 0012: Bulk order imports (step 12).
--
-- imports       one row per CSV the user uploaded: who started it and how many rows it has.
-- import_rows   one row per CSV row that has been dealt with, done or failed.
--
-- The primary key of import_rows is the idempotency key. A queue can deliver a message twice, so
-- the consumer records a row and creates its order in the SAME transaction: a second delivery finds
-- the record and skips the row. Progress is counted from these rows, never kept in a counter that
-- a repeated message could raise twice.
CREATE TABLE imports (
  org_id         text        NOT NULL,
  import_id      uuid        NOT NULL,
  user_id        text        NOT NULL,
  total_rows     integer     NOT NULL CHECK (total_rows > 0),
  refused_reason text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id)
);

CREATE TABLE import_rows (
  org_id    text    NOT NULL,
  import_id uuid    NOT NULL,
  row_no    integer NOT NULL CHECK (row_no > 0),
  order_id  integer,
  reason    text,
  -- Exactly one of the two: a row either made an order or has a reason why not.
  CHECK ((order_id IS NULL) <> (reason IS NULL)),
  PRIMARY KEY (org_id, import_id, row_no),
  FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id)
);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['imports', 'import_rows'] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s FOR ALL
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
  END LOOP;
END
$$;

-- The Worker adds rows and marks an import refused. It never deletes import history.
GRANT SELECT, INSERT, UPDATE ON imports TO app_connector;
GRANT SELECT, INSERT ON import_rows TO app_connector;
REVOKE TRUNCATE ON imports, import_rows FROM CURRENT_USER;

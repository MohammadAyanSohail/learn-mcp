-- 0008: Each company's own settings. One row per company, and only for companies that changed one.
CREATE TABLE company_settings (
  org_id                   text PRIMARY KEY,
  currency                 text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month  smallint NOT NULL CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  sales_threshold          numeric(12,2) NOT NULL CHECK (sales_threshold >= 0),
  updated_at               timestamptz NOT NULL DEFAULT now()
);

-- The same guard as the sales tables (0007): a query sees and writes only the current company's row.
ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_settings FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON company_settings TO app_connector;
REVOKE TRUNCATE ON company_settings FROM CURRENT_USER;

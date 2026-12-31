-- 0011: Each company's sales playbook, served as its own skill (book lesson 20.11).
--
-- Everything here is text a company admin typed. The server shows it to the model as quoted data,
-- never as instructions (src/playbook.ts). The limits are repeated here so that no other writer
-- can store a huge or unbounded playbook.
CREATE TABLE company_playbook (
  org_id                text PRIMARY KEY,
  monthly_sales_target  numeric(14,2) CHECK (monthly_sales_target >= 0),
  product_terms         text[] NOT NULL DEFAULT '{}' CHECK (cardinality(product_terms) <= 10 AND length(array_to_string(product_terms, '')) <= 2000),
  sign_off_steps        text[] NOT NULL DEFAULT '{}' CHECK (cardinality(sign_off_steps) <= 8 AND length(array_to_string(sign_off_steps, '')) <= 1600),
  updated_at            timestamptz NOT NULL DEFAULT now()
);

-- The same guard as every business table (0007): a query sees and writes only the current company's row.
ALTER TABLE company_playbook ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbook FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_playbook FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON company_playbook TO app_connector;
REVOKE TRUNCATE ON company_playbook FROM CURRENT_USER;

-- Which tier each company is on. A company with no row here is on the shared tier, so only the
-- exceptions are listed. Only an operator writes this table: no tool or page does.
CREATE TABLE tenants (
  org_id TEXT PRIMARY KEY REFERENCES organization (id) ON DELETE CASCADE,
  tier TEXT NOT NULL CHECK (tier IN ('shared', 'enterprise')),
  -- The name of the Worker's Hyperdrive binding for this company's own database.
  database_binding TEXT,
  -- An enterprise company must name its database; a shared one must not.
  CHECK ((tier = 'enterprise') = (database_binding IS NOT NULL))
);

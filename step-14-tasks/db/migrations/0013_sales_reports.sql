-- 0013: Year-end sales reports (step 13).
--
-- One row per Workflow run. report_id IS the Workflow's instance ID, so a step that runs twice
-- finds the same row instead of adding a second report. The start tool creates the row, and the
-- Workflow only ever updates it.
--
--   building ─▶ awaiting_approval ─▶ published
--      │                 ├─▶ expired   (nobody approved in time)
--      └─▶ failed        └─▶ refused   (the approver or the starter lost the right)
--
-- The row is also what lasts: Cloudflare keeps a finished instance for only 3 days on the free plan.
CREATE TABLE sales_reports (
  org_id       text        NOT NULL,
  report_id    uuid        NOT NULL,
  user_id      text        NOT NULL,
  year         integer     NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  status       text        NOT NULL DEFAULT 'building'
                           CHECK (status IN ('building', 'awaiting_approval', 'published', 'expired', 'refused', 'failed')),
  current_step text        NOT NULL DEFAULT 'queued',
  totals       jsonb,
  reason       text,
  approved_by  text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  decided_at   timestamptz,
  PRIMARY KEY (org_id, report_id)
);

ALTER TABLE sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_reports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON sales_reports FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The Worker never deletes a report: "expired" is a status, so the reason stays visible.
GRANT SELECT, INSERT, UPDATE ON sales_reports TO app_connector;
REVOKE TRUNCATE ON sales_reports FROM CURRENT_USER;

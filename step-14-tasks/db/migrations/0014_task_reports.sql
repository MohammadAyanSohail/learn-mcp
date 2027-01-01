-- 0014: Reports as MCP tasks (step 14): more than one year, a question before a big one, cancelling.
--
--   (more than a year)  awaiting_confirmation ─▶ building ─▶ awaiting_approval ─▶ ...
--   any open state      ─▶ cancelled
--
-- to_year is NULL for a one-year report, so the rows written by step 13 stay valid.
ALTER TABLE sales_reports ADD COLUMN to_year integer;
ALTER TABLE sales_reports ADD CONSTRAINT sales_reports_to_year_check
  CHECK (to_year IS NULL OR to_year BETWEEN year + 1 AND year + 4);

ALTER TABLE sales_reports DROP CONSTRAINT sales_reports_status_check;
ALTER TABLE sales_reports ADD CONSTRAINT sales_reports_status_check
  CHECK (status IN ('awaiting_confirmation', 'building', 'awaiting_approval', 'published', 'expired', 'refused', 'failed', 'cancelled'));

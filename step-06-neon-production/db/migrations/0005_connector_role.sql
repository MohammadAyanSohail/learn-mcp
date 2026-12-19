-- 0005: A least-privilege role for the Worker (book lessons 19.8 and 19.9).
--
-- Two roles from now on:
--   the owner role (the one in your owner connection string) runs migrations and owns the tables;
--   app_connector is the only role the Worker connects as. It can read and write business rows,
--   and nothing else: no schema changes, no TRUNCATE, and above all no BYPASSRLS.
--
-- Why a migration and not the Neon console: a role made in the console or the API joins
-- neon_superuser and gets BYPASSRLS, which skips every row-level security policy (lesson 19.9).
--
-- No password here: this file is committed. scripts/set-connector-password.ts sets it and writes
-- the connector's connection string to a git-ignored file.

-- Roles belong to the whole branch, not one database, so the role may already exist (another
-- database on the branch, such as a test database, ran this file first). Create it once. If it
-- already exists, check it instead of altering it: on Neon the owner isn't a superuser, and only a
-- superuser may even mention SUPERUSER or BYPASSRLS in ALTER ROLE. A role made some other way with
-- extra powers stops the migration, so it can never be used by mistake.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_connector') THEN
    CREATE ROLE app_connector WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT;
  ELSIF EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'app_connector'
      AND (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR NOT rolcanlogin)
  ) THEN
    RAISE EXCEPTION 'app_connector already exists with unsafe powers (superuser, BYPASSRLS, CREATEROLE or CREATEDB). Drop it and run the migrations again.';
  END IF;
END
$$;

-- Take away what every role (PUBLIC) gets by default and the Worker doesn't need. The connector
-- is then given back only what it uses, below.
--   TEMPORARY: no temporary tables, which could hide work from the schema we review.
--   CREATE on public: no new tables or functions in the business schema (PostgreSQL 15+ already
--   does this; saying it keeps it true on any server).
--   staging: the old spreadsheet tables from step 5, kept for teaching, not for the Worker.
DO $$
BEGIN
  EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC', current_database());
  -- CONNECT: the connector may open a connection to this database at all.
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO app_connector', current_database());
END
$$;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON SCHEMA staging FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA staging FROM PUBLIC;

-- USAGE on the schema: the connector can look up objects in public. It is not yet a right to read
-- any table: each table below is granted one by one.
GRANT USAGE ON SCHEMA public TO app_connector;

-- Rows only: read, add, change and delete. No TRUNCATE (row-level security doesn't apply to it, so
-- it would empty every company's rows at once), no REFERENCES or TRIGGER, and no ALTER or DROP,
-- because only a table's owner can change it. schema_migrations is left out on purpose.
-- A new business table in a later migration needs its own GRANT line like these.
GRANT SELECT, INSERT, UPDATE, DELETE ON categories, products, customers, orders, order_items TO app_connector;

-- USAGE on sequences: lets an INSERT take the next number from a sequence (nextval). Today's tables
-- use plain integer keys, so it grants nothing yet. "ALL SEQUENCES" means the ones that exist now:
-- a later migration that adds a sequence must grant USAGE on it too.
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO app_connector;

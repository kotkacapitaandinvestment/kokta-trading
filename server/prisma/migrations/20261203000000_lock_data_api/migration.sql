-- Close Supabase's Data API on Kotka's tables.
--
-- Kotka's server talks to Postgres directly, through Prisma, as the role that
-- owns these tables. Supabase also serves the public schema over its Data API
-- (REST and GraphQL) to the `anon` and `authenticated` roles, and by default
-- grants them full rights on every table. Kotka never uses that API, so:
--
--   1. Every table gets row-level security with no policies. Roles other than
--      the owner (and those with BYPASSRLS) can then see and change nothing.
--   2. On Supabase, `anon` and `authenticated` lose their rights on existing
--      tables and sequences, and on the ones later migrations create.
--
-- The owner is exempt from row-level security, so the app is unaffected.
-- A migration that creates a table must also run
-- ALTER TABLE "<name>" ENABLE ROW LEVEL SECURITY;
-- (server/test/security/database.test.js checks this).

DO $$
DECLARE
  t record;
BEGIN
  FOR t IN
    SELECT c.relname
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = current_schema()
      AND c.relkind IN ('r', 'p')
      AND NOT c.relrowsecurity
  LOOP
    EXECUTE format('ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY', current_schema(), t.relname);
  END LOOP;
END $$;

DO $$
DECLARE
  api_role text;
BEGIN
  FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = api_role) THEN
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM %I', current_schema(), api_role);
      EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA %I FROM %I', current_schema(), api_role);
      EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I REVOKE ALL ON TABLES FROM %I', current_user, current_schema(), api_role);
      EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I REVOKE ALL ON SEQUENCES FROM %I', current_user, current_schema(), api_role);
      EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I REVOKE ALL ON FUNCTIONS FROM %I', current_user, current_schema(), api_role);
    END IF;
  END LOOP;
END $$;

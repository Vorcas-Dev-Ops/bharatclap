-- Database-level search_path for the shared BharatClap database.
--
-- WHY THIS EXISTS
-- ---------------
-- The application stores its data in ten per-domain schemas (auth, catalog,
-- booking, provider, payment, accounting, notification, masking, logs,
-- migration) and the services always qualify their table names, e.g.
-- `SELECT * FROM auth.admins`. Postgres itself, however, defaults to
-- search_path = "$user", public, so a client that browses "the tables of
-- this database" only ever sees the three leftover PostGIS objects in
-- `public`. An operator opening the database in a SQL GUI was therefore
-- told the database was empty, and psql's `\dt` listed nothing either.
--
-- Setting the search_path on the DATABASE makes every new session resolve
-- unqualified names against the application schemas, so the tables are
-- visible in every client. `public` stays first in the list, which keeps the
-- write target of an unqualified CREATE TABLE exactly where it was before.
--
-- WHY THIS IS NOT A MIGRATION
-- --------------------------
-- It is a database-level setting, not a schema object, and it applies to
-- connections that are opened after the change. The migration runner tracks
-- schema objects in `migration.schema_migrations`; a setting like this does
-- not belong in that ledger and must not be applied through it.
--
-- USAGE
--   psql -U postgres -h 127.0.0.1 -p 5432 -d postgres -v ON_ERROR_STOP=1 \
--        -f scripts/database_search_path.sql
--
-- The block is guarded, so the script is safe to run against any database
-- (including a freshly initialised Docker stack where the target database
-- does not exist yet) and safe to re-run: it overwrites the setting with the
-- same value. Existing sessions keep their old search_path until they
-- reconnect.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_database WHERE datname = 'bharatclap_migration_test') THEN
    EXECUTE 'ALTER DATABASE bharatclap_migration_test '
         || 'SET search_path TO public, auth, catalog, booking, provider, payment, '
         || 'accounting, notification, masking, logs, migration';
    RAISE NOTICE 'search_path set on bharatclap_migration_test';
  ELSE
    RAISE NOTICE 'bharatclap_migration_test does not exist - nothing to configure';
  END IF;
END
$$;

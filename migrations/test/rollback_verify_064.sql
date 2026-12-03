-- rollback_verify_064.sql
-- CI/test-DB only: verifies migration 064 can be rolled back and re-applied
-- cleanly, then refreshes the ledger checksum. DO NOT run in production.
-- Usage:
--   psql "<DATABASE_URL>" -v ON_ERROR_STOP=1 -P pager=off \
--     -v ck="<sha256 of 064 file, lowercase>" \
--     -f migrations/test/rollback_verify_064.sql

\set ON_ERROR_STOP on

-- 1. Roll back.
\i migrations/test/rollback_064_catalog_pricing_model.sql

-- 2. Assert everything 064 created is gone.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'catalog' AND table_name = 'subservices'
      AND column_name IN ('pricing_model_type', 'pricing_config')
  ) THEN
    RAISE EXCEPTION 'rollback_verify_064: columns still present after rollback';
  END IF;
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'catalog'
      AND table_name IN ('subservice_option_groups', 'subservice_addons')
  ) THEN
    RAISE EXCEPTION 'rollback_verify_064: new tables still present after rollback';
  END IF;
  RAISE NOTICE 'rollback_verify_064: rollback assertions passed';
END $$;

-- 3. Re-apply.
\i migrations/064_catalog_pricing_model.sql

-- 4. Assert the schema is back exactly as 064 defines it.
DO $$
BEGIN
  IF (
    SELECT count(*) FROM information_schema.columns
    WHERE table_schema = 'catalog' AND table_name = 'subservices'
      AND column_name IN ('pricing_model_type', 'pricing_config')
  ) <> 2 THEN
    RAISE EXCEPTION 'rollback_verify_064: columns missing after re-apply';
  END IF;
  IF (
    SELECT count(*) FROM information_schema.tables
    WHERE table_schema = 'catalog'
      AND table_name IN ('subservice_option_groups', 'subservice_addons')
  ) <> 2 THEN
    RAISE EXCEPTION 'rollback_verify_064: tables missing after re-apply';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'subservices_pricing_model_type_check'
  ) THEN
    RAISE EXCEPTION 'rollback_verify_064: type CHECK missing after re-apply';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'subservices_time_block_config_check'
  ) THEN
    RAISE EXCEPTION 'rollback_verify_064: time_block CHECK missing after re-apply';
  END IF;
  RAISE NOTICE 'rollback_verify_064: re-apply assertions passed';
END $$;

-- 5. Refresh the ledger checksum to the re-applied file.
INSERT INTO migration.schema_migrations (filename, checksum, execution_time_ms)
VALUES ('064_catalog_pricing_model.sql', :'ck', 0)
ON CONFLICT (filename) DO UPDATE SET checksum = EXCLUDED.checksum;

SELECT filename, left(checksum, 12) AS ck
FROM migration.schema_migrations
WHERE filename = '064_catalog_pricing_model.sql';

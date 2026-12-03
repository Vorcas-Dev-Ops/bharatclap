-- rollback_verify_063.sql — CI-style rollback round-trip for migration 063.
-- Runs: rollback 063 -> assert gone -> re-apply 063 -> assert restored ->
-- refresh the ledger checksum. Pass :ck = SHA-256 of the 063 file.
\pset pager off

\echo '=== 1. ROLLBACK 063 ==='
\i migrations/test/rollback_063_recurring_per_occurrence_price.sql

\echo '=== 2. AFTER ROLLBACK (expect col=0, chk_narrow=t) ==='
SELECT
  (SELECT count(*) FROM information_schema.columns
    WHERE table_schema='booking' AND table_name='recurring_runs'
      AND column_name='price_approved_for_occurrence') AS col,
  (SELECT pg_get_constraintdef(oid) NOT LIKE '%PENDING_GATEWAY%'
     FROM pg_constraint WHERE conname='refunds_status_check') AS chk_narrow;

\echo '=== 3. RE-APPLY 063 ==='
\i migrations/063_recurring_per_occurrence_price.sql

\echo '=== 4. AFTER RE-APPLY (expect col=1, chk_wide=t) ==='
SELECT
  (SELECT count(*) FROM information_schema.columns
    WHERE table_schema='booking' AND table_name='recurring_runs'
      AND column_name='price_approved_for_occurrence') AS col,
  (SELECT count(*) FROM pg_constraint
    WHERE conname='refunds_status_check'
      AND pg_get_constraintdef(oid) LIKE '%PENDING_GATEWAY%') AS chk_wide;

\echo '=== 5. LEDGER CHECKSUM REFRESH ==='
INSERT INTO migration.schema_migrations (filename, checksum, execution_time_ms)
VALUES ('063_recurring_per_occurrence_price.sql', :'ck', 0)
ON CONFLICT (filename) DO UPDATE SET checksum = EXCLUDED.checksum;

SELECT filename, checksum FROM migration.schema_migrations
WHERE filename = '063_recurring_per_occurrence_price.sql';

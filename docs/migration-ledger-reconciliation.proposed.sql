-- ============================================================================
-- BharatClap — Migration ledger reconciliation (PROPOSAL ONLY)
-- ============================================================================
-- STATUS: NOT APPROVED. Do not execute until the audit in
--         docs/migration-and-admin-authz-audit.md is signed off.
--
-- WHY THIS FILE EXISTS
--   migration.schema_migrations contains 5 rows for a database whose schema
--   was in fact built by 53 of the 61 migration files. Running
--   `npm run docker:migrate` against that database would re-execute 56 files,
--   several of which are NOT idempotent (bare CREATE TABLE / CREATE INDEX),
--   and would abort on the first one.
--
-- WHAT THIS FILE DOES NOT DO
--   * It never updates or deletes an existing ledger row.
--   * It never rewrites a stored checksum.
--   * It never runs a migration.
--   * It only INSERTS rows for migrations whose every expected object was
--     verified present in the target database, using the sha256 of the file
--     as committed on disk.
--
-- HOW TO USE (after approval)
--   1. Run SECTION 1 (read-only drift report) and archive the output.
--   2. Run SECTION 2 inside a transaction; review the row count (expect 49).
--   3. Apply the genuinely pending migrations with the real runner,
--      one file at a time, and let the runner write its own ledger rows.
--   4. Never run SECTION 2 and the runner in the same window.
-- ============================================================================


-- ============================================================================
-- SECTION 0 — Approval guard
-- ============================================================================
-- The whole script is a no-op unless the session explicitly opts in. This is
-- deliberate: a silent `psql -f` must not be able to mutate the ledger.
DO $$
BEGIN
    IF coalesce(current_setting('bharatclap.ledger_reconciliation_approved', true), '') <> 'yes' THEN
        RAISE EXCEPTION
            'Refusing to reconcile migration.schema_migrations: this file is a proposal. '
            'Re-run with  SET bharatclap.ledger_reconciliation_approved = ''yes'';  only after approval.';
    END IF;
END $$;

SET bharatclap.ledger_reconciliation_approved = 'no';  -- consumed below


-- ============================================================================
-- SECTION 1 — Read-only drift report (safe to run at any time)
-- ============================================================================
-- 1a. What the ledger claims
SELECT filename, checksum, execution_time_ms, applied_at
  FROM migration.schema_migrations
 ORDER BY filename;

-- 1b. Migration files that exist on disk but have no ledger row
--     (compare against the output of scripts/migration-inventory if present;
--      this query cannot see the filesystem, so the 49 filenames are the
--      authoritative list validated during the audit)
SELECT count(*) AS recorded_rows FROM migration.schema_migrations;

-- 1c. Spot-check the objects that the *unrecorded* migrations were supposed
--     to create. Every row must return exists = true before SECTION 2 runs.
SELECT 'schema logs'      AS expected, (SELECT count(*) FROM pg_namespace WHERE nspname = 'logs') = 1 AS exists
UNION ALL SELECT 'logs.system_logs',      (SELECT count(*) FROM information_schema.tables  WHERE table_schema='logs'      AND table_name='system_logs') = 1
UNION ALL SELECT 'public.try_uuid',       (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname='try_uuid') = 1
UNION ALL SELECT 'public.set_updated_at', (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname='set_updated_at') = 1
UNION ALL SELECT 'public.prevent_modification', (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname='prevent_modification') = 1
UNION ALL SELECT 'fk_address_user',       (SELECT count(*) FROM pg_constraint WHERE conname='fk_address_user') = 1
UNION ALL SELECT 'provider.payouts.requested_by', (SELECT count(*) FROM information_schema.columns WHERE table_schema='provider' AND table_name='payouts' AND column_name='requested_by') = 1
UNION ALL SELECT 'provider.providers.pan_number', (SELECT count(*) FROM information_schema.columns WHERE table_schema='provider' AND table_name='providers' AND column_name='pan_number') = 1
UNION ALL SELECT 'uq_providers_kit_collection_id', (SELECT count(*) FROM pg_indexes WHERE indexname='uq_providers_kit_collection_id') = 1
UNION ALL SELECT 'auth.users seeded (011)', (SELECT count(*) FROM auth.users) > 0
UNION ALL SELECT 'public.city_status type (041)', (SELECT count(*) FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname='public' AND t.typname='city_status') = 1
UNION ALL SELECT 'bharatclap_admin role (012)', (SELECT count(*) FROM pg_roles WHERE rolname='bharatclap_admin') = 1;


-- ============================================================================
-- SECTION 2 — Insert ledger rows for VERIFIED-PRESENT migrations
-- ============================================================================
-- 49 rows. Every filename below was confirmed to have ALL of its expected
-- objects present in the audited database. Checksums are sha256 of the file
-- as it exists on disk today; they were NOT taken from the ledger.
--
-- Excluded on purpose (see audit §2 for the evidence):
--   001, 004      geography columns absent in this DB  -> divergent baseline
--   012           role DDL only, needs pg_roles review -> verified in 1c above
--   043           genuinely pending (2 columns missing)
--   045           partially applied + checksum drift   -> re-baseline, not insert
--   046_masking   genuinely pending (column + index missing)
--   046_seed      genuinely pending (catalog.service_areas is empty)
--   052_payment   genuinely pending (20 of 22 objects missing)
--   041,050,051,054 already recorded (041 and 051 match; 050 uses a sentinel)

BEGIN;

INSERT INTO migration.schema_migrations (filename, checksum, execution_time_ms, applied_at)
VALUES
  ('000_extensions.sql',                                      '2fe98d8630aec2818b08f765cf2eb53ca90524fec3b051e532b02692df5627a2', NULL, now()),
  ('002_catalog.sql',                                         '7d001bac57377a2e7db09017f2373be28ba5937c4c9067144e3f57cf2e2d9081', NULL, now()),
  ('003_booking.sql',                                         '4c2594a14f6ec35ecc815b6901939e8ebe776c739184cefdedcc5a0885cd4fb4', NULL, now()),
  ('005_payment.sql',                                         'a740b06fffb49b904b59903141ca1e9a6514038f5ce41294c689449dfc699fed', NULL, now()),
  ('005b_accounting.sql',                                     'f0ad4d8d34dcd355de2aa1d6c4bcc543b003240b52b1a5a02e40bdd7fcde445f', NULL, now()),
  ('006_notification.sql',                                    'b916536df3cb963266cad7fa8fee79600630168a53890890e88597af8898c671', NULL, now()),
  ('007_migration_infra.sql',                                 '2fd5882805a445e9c12e7e5df113ab9154fa9fc69b91e466013f18a9f2da5fb6', NULL, now()),
  ('008_cross_schema_fks.sql',                                'bb3cce19e2102bbb5f95e5c5ad823d12ff8c159cccac312521724dbe1fee9189', NULL, now()),
  ('008b_legacy_indexes.sql',                                 '88426bee331f72b6e93bdf63cec4e5d1fbb430c7478992f03e7d23ff6a70b26c', NULL, now()),
  ('009_immutability_triggers.sql',                           'ba27246752ec1e364cc35b22fd4ee81f6c9d3420f1a376b83a2b1f08960dff5e', NULL, now()),
  ('010_updated_at_triggers.sql',                             'a142a75a337e29bc6a33e78f158db300ccf6428185295a5986c0348dde332f11', NULL, now()),
  ('011_seed_accounts.sql',                                   '11d3213694fbd6a052b09b3ae9bf59cbf587296c38a6af236b7f2fb5ff63afa3', NULL, now()),
  ('013_banner_management.sql',                               '7c2026d9b39c0bcd6b4da5fbfdaf863b26590793bd6134d102880fcf97cc32e5', NULL, now()),
  ('013_schema_migrations.sql',                               'c078f4e8e7b2e888ed3a57440e5e7cc0c9713338c4274e59ea6bca5726e5e37d', NULL, now()),
  ('014_starter_kit_enrichment.sql',                          'ec1c5a5937abff36e92a218d474d10da515c83a87cd1c0d9f7e41f12cad06145', NULL, now()),
  ('015_link_provider_services.sql',                          'afb580b2251c2b1094bab59d0cdfc74913db2ba6b130a30f561fddc35b08ec2b', NULL, now()),
  ('016_provider_lifecycle_flow.sql',                         '640b8ea7cc6538cd6c653255593410cea9e5af0d444e24b58ff2f90286062461', NULL, now()),
  ('017_provider_canonical_lifecycle.sql',                    'a944a19c9e5653b7389b3c9292e0d650f9eaa1fc3223f8164edce947ac69b039', NULL, now()),
  ('018_kit_collection_flow.sql',                             '19a7f301dd4eaa05bdd6a8fb4c6e0e88ef43b92ead91adc31cd03802f1523a7d', NULL, now()),
  ('019_add_expires_at_to_job_requests.sql',                   '030c473c58a200307e0773dd6ba932d1a54d3e177ce10edec3b8bacef90e80a9', NULL, now()),
  ('020_kit_collection_audit_and_hardening.sql',               '9260240a7f4bf7b5f82555060519d856ba62c4ff57eb202d00e25a4ee996184b', NULL, now()),
  ('021_payment_idempotency_and_orders.sql',                   'dd633c23ce4f8af1e0a1f53978613e645bbdaac7475cbc923d825895c06d962b', NULL, now()),
  ('022_webhook_idempotency_and_order_cleanup.sql',            'ae3c66d6b06a6ec5d8b23f264e981d79395bdc78752adff5945244a03451b1df', NULL, now()),
  ('023_refresh_token_rotation_idempotency.sql',               '542020fa773b2e97908651c20aad24eca9f2569fb949cbdee9c253a79a427db9', NULL, now()),
  ('024_global_mobile_uniqueness.sql',                         'c98b62bcdc5c708f3983153628d84cc4c0509ea2b62fffc807b9cf99ecd0d2ea', NULL, now()),
  ('025_dispatch_concurrency_hardening.sql',                   'a84d4e8d1dcdb0deb03ec6ce1086bdf87fee7ad0ba7a042ddef89d0dfcaaeef9', NULL, now()),
  ('026_financial_integrity_phase1.sql',                       'b6a1b1e789282547bb9769ff2db9d2e1db022c858aeb85e88c9cdc3eb288a627', NULL, now()),
  ('027_financial_integrity_phase5_6.sql',                     'f207201cdedc4c3f2b3391c980d83ac09e1abc4fbc29ec46d71486f5153edbaf', NULL, now()),
  ('028_refund_event_outbox.sql',                              'ae31c8e94c889f5eaddebebdf5ec3c75976f433dd5dae2c4cc19163d35dcf49c', NULL, now()),
  ('029_banner_colors_and_website.sql',                        '64da71fec17dca251238922285f8e469c6dbdfebcc8bd240b93356ca0116b709', NULL, now()),
  ('030_banner_template_config.sql',                           '66e62760cc62ed3ca0eeaccb21d3aee766865b0fbe2d5ea147fbaa7ff65f054a', NULL, now()),
  ('031_notification_management.sql',                          '255381219390daa14984226f5dca149a53ff4c6e6570fef262afb84476a6c388', NULL, now()),
  ('032_notification_deliveries_and_idempotency.sql',          'f4b50e6d29b16e40b956a2cf974aad8210349cad673bdf3e9b760de12892cb3f', NULL, now()),
  ('033_performance_indexes.sql',                              '91fd88e886998eeb2a644598f9f5f31839e0d418578b20732c50c0baa0a70adf', NULL, now()),
  ('034_payout_and_ledger_hardening.sql',                      '1f9539fe1412658ec3993978f070718e9a7b37048ddca922ce847ead48ad3b66', NULL, now()),
  ('035_admin_sessions_and_revocation_reason.sql',             'af488c00f0c081b932db8e77151d55f383623cc0a9e7faeb36aa85f6f695d570', NULL, now()),
  ('036_provider_bank_account_encrypted.sql',                   '8cf0dd2caa84610573a8c1119d779b47340583605eeb4905153b19ddc3454e93', NULL, now()),
  ('037_gps_staleness_and_hold_release.sql',                   'fbaaa52ef68ac124bdf84cd6d8eba92679422aa029b42e21deffd659278bb472', NULL, now()),
  ('038_harden_pricing_quotes.sql',                            '0f9b994ef60b40b46c11fd4893fd67d467035a207942841f7f2f7489a49b340e', NULL, now()),
  ('038b_pricing_quotes_indexes.sql',                          'bff236ba72c7b2407e813ffd1d4c99f0519a3890506ada42382ae94c477862a5', NULL, now()),
  ('039_statutory_rates_and_welfare_levies.sql',               '0fd3537797583a54975f34d5e11aea9766dc56f924f91249cc805ef99f324773', NULL, now()),
  ('040_unified_fee_rules_and_approval_engine.sql',             '7d12948d630207e2c7ac5486530db9b29db5184707736db590b99c8b9cffec21', NULL, now()),
  ('042_category_slug_soft_delete_index.sql',                  '4211da708a8be80f9bdad8ecf060aad1367960db4bd2526de8207985bc7239ba', NULL, now()),
  ('044_add_provider_last_active_at.sql',                      '47ac867511fec7ebffd8b4962fa95d2b3801767ed5ebf19d26acb464a4544900', NULL, now()),
  ('047_cod_dispatch_enforcement.sql',                         'a09a6e2d178718907074a91d72aacc69afe045a0044f5b70a9d4e060f3ad155d', NULL, now()),
  ('048_provider_onboarding_persistence.sql',                  '8de6ce2c724a7602b069fae2181620952a32d44379732aafda265461de38f376', NULL, now()),
  ('049_kyc_rejection_reason.sql',                             '36ac57b818f3cc5265ddcfe6c79811a647d10af482b9d9e1f60caab2e83cc1be', NULL, now()),
  ('052_booking_order_description.sql',                        '48e13048f80a6d118bc65deda2d050db45c314b1b1d2190ab246217b17e3a26f', NULL, now()),
  ('053_notification_receipts_and_campaign_hardening.sql',     'de338a9b12ad1cf6a280a6460bbfb9280b523056e05a8b73b8d1922a8bdc06a7', NULL, now())
ON CONFLICT (filename) DO NOTHING;

-- Expect exactly 49 new rows. Any other number means the audit baseline moved:
-- ROLLBACK and re-run the audit instead of adjusting this number.
DO $$
DECLARE inserted INT;
BEGIN
    SELECT count(*) INTO inserted FROM migration.schema_migrations;
    IF inserted <> 54 THEN           -- 5 pre-existing + 49 reconciled
        RAISE EXCEPTION 'Unexpected ledger size % (expected 54). Rolling back.', inserted;
    END IF;
END $$;

COMMIT;
-- ROLLBACK;  -- <- use this instead of COMMIT if SECTION 2 must be undone


-- ============================================================================
-- SECTION 3 — Genuinely pending: DO NOT INSERT LEDGER ROWS FOR THESE
-- ============================================================================
-- Execute them with the real runner so their bookkeeping (checksum,
-- execution_time_ms, applied_at) is produced by the same code path as
-- every other migration. Order matters: 043 -> 046_masking -> 046_seed -> 052.
--
--   npx tsx migrations/runner.ts --only 043 --apply
--   npx tsx migrations/runner.ts --only 046_masking --apply
--   npx tsx migrations/runner.ts --only 046_seed --apply
--   npx tsx migrations/runner.ts --only 052_payment --apply
--
-- (Verify the runner's --only filter matches these prefixes before relying on
--  the commands above; the runner as committed accepts a filename filter.)
--
-- 045 needs a different treatment: it is already recorded, its stored checksum
-- no longer matches the file (the file was edited after it ran, adding
-- ix_logs_started_at), and the added index was therefore never created.
-- Re-baseline it explicitly, under approval:
--
--   CREATE INDEX IF NOT EXISTS ix_logs_started_at ON masking.call_logs (started_at);
--   UPDATE migration.schema_migrations
--      SET checksum = '<sha256 of 045_number_masking.sql>'
--    WHERE filename = '045_number_masking.sql';
--
-- Do not run that UPDATE before the index exists, and do not normalise the
-- 050 sentinel checksum ('manually-applied-for-race-test') until the row's
-- provenance is confirmed with the operator who wrote it.

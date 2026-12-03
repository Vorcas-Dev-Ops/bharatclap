-- g4a_scope_pricing_evidence.sql
-- Gate 4A real-database evidence. Run against bharatclap_migration_test with
-- ON_ERROR_STOP=0 so the NEGATIVE probes (unique conflict, immutability
-- trigger, bad CAS) print their real Postgres errors instead of aborting.
-- The rehearsal DB is schema-only, so each section seeds its own fixture
-- chain (address -> booking -> amendment). Every section runs inside an
-- explicit transaction that ends in ROLLBACK: the live database is left
-- byte-identical.

\set ON_ERROR_STOP 0
\echo '=== GATE 4A REAL-DB EVIDENCE ==='

\echo ''
\echo '--- 1. Migration 068 present on the live schema (expect 12 rows) ---'
SELECT table_name, column_name, data_type, is_nullable
FROM information_schema.columns
WHERE (table_schema = 'booking' AND table_name = 'booking_amendments'
       AND column_name IN ('quote_version','pricing_snapshot_version','refund_idempotency_key'))
   OR (table_schema = 'booking' AND table_name = 'booking_financial_snapshots'
       AND column_name IN ('commission_gst_amount','tds_amount','tcs_amount',
                           'commission_rule_version','commission_rule_source','platform_fee_source',
                           'tax_config_version','tax_config_source','calc_inputs'))
ORDER BY table_name, column_name;

\echo ''
\echo '--- 2. Immutable snapshot: write MAX+1, replay-conflict, UPDATE/DELETE refused ---'
BEGIN;
SELECT id AS ref_user FROM auth.users ORDER BY created_at LIMIT 1 \gset
SELECT id AS ref_sub FROM catalog.subservices ORDER BY id LIMIT 1 \gset

INSERT INTO auth.addresses (user_id, address_type, house_no_building, address_line_1,
  area_locality, city, district, state, country, pincode, latitude, longitude,
  formatted_address, is_verified, is_default)
VALUES (:'ref_user'::uuid, 'Home', 'G4A', 'G4A evidence line', 'evidence', 'Bengaluru',
  'Bengaluru', 'KA', 'IN', '560001', 12.97, 77.59, 'G4A evidence address', false, false)
RETURNING id \gset addr_

INSERT INTO booking.bookings (booking_id, user_id, subservice_id, address_id,
  scheduled_at, booking_time, status, payment_status, finance_status,
  service_price, payable_amount, payment_method)
VALUES ('G4A-EV-2-' || gen_random_uuid()::text, :'ref_user'::uuid, :'ref_sub'::uuid,
  :'addr_id'::uuid, NOW(), '12:00', 'in_progress', 'completed', 'pending',
  600, 600, 'prepaid')
RETURNING id, version \gset bk_

SELECT :'bk_id' AS fixture_booking, :bk_version AS live_version;

\echo >>> write the Gate-4A amendment snapshot (same column set as writeFinancialSnapshot):
INSERT INTO booking.booking_financial_snapshots (
  booking_id, snapshot_version, base_price, slot_charge, surge, coupon_code,
  discount_amount, platform_fee, commission_amount, gst_amount, provider_share,
  customer_payable, currency, reason,
  service_gst_rate_pct, service_gst_amount, platform_fee_base, platform_fee_gst,
  platform_fee_rule_version, commission_pct, tax_regime, cod_due_amount, provider_net_amount,
  commission_gst_amount, tds_amount, tcs_amount,
  commission_rule_version, commission_rule_source, platform_fee_source,
  tax_config_version, tax_config_source, calc_inputs
)
SELECT
  :'bk_id'::uuid, 1, 800, 0, 0, NULL,
  0, 49, 120, 40, 680,
  899, 'INR', 'GATE4A EVIDENCE scope change applied',
  5, 40, 41.53, 7.47,
  7, 15, 'SECTION_9_5_ECO', 0, 680,
  0, 1, 0,
  4, 'fee_rules', 'fee_rules',
  'v1', 'default_regime', '{"evidence": true}'::jsonb
RETURNING id AS wrote_id, snapshot_version AS wrote_v \gset snap_
SELECT :'snap_wrote_id' AS wrote_snapshot_id, :snap_wrote_v AS snapshot_version;

\echo >>> app-shaped replay (WITH nxt computing a STALE v=1, as two concurrent retried
\echo     applies would) with ON CONFLICT DO NOTHING - expect INSERT 0 0, no second row:
WITH nxt AS (SELECT 1::bigint AS v)
INSERT INTO booking.booking_financial_snapshots (booking_id, snapshot_version, base_price, customer_payable, currency, reason)
SELECT :'bk_id'::uuid, nxt.v, 800, 899, 'INR', 'GATE4A EVIDENCE on-conflict attempt' FROM nxt
ON CONFLICT (booking_id, snapshot_version) DO NOTHING
RETURNING id;

\echo >>> raw replay of the same (booking_id, snapshot_version) - expect unique-index ERROR:
SAVEPOINT sp_replay;
INSERT INTO booking.booking_financial_snapshots (
  booking_id, snapshot_version, base_price, customer_payable, currency, reason
) VALUES (:'bk_id'::uuid, 1, 800, 899, 'INR', 'GATE4A EVIDENCE replay attempt');
ROLLBACK TO sp_replay;

\echo >>> attempt to MUTATE the snapshot - expect IMMUTABLE RECORD trigger ERROR:
SAVEPOINT sp_upd;
UPDATE booking.booking_financial_snapshots SET base_price = 1 WHERE id = :'snap_wrote_id'::uuid;
ROLLBACK TO sp_upd;

\echo >>> attempt to DELETE the snapshot - expect IMMUTABLE RECORD trigger ERROR:
SAVEPOINT sp_del;
DELETE FROM booking.booking_financial_snapshots WHERE id = :'snap_wrote_id'::uuid;
ROLLBACK TO sp_del;

\echo >>> snapshot still intact after all refused mutations:
SELECT snapshot_version, base_price, customer_payable, commission_rule_version, tax_config_version
FROM booking.booking_financial_snapshots WHERE booking_id = :'bk_id'::uuid ORDER BY snapshot_version;

ROLLBACK;
\echo (section 2 ROLLED BACK - live DB untouched)

\echo ''
\echo '--- 3. Negative-delta refund obligation: idempotent, created PENDING, amount stored positive ---'
BEGIN;
SELECT id AS ref_user FROM auth.users ORDER BY created_at LIMIT 1 \gset
SELECT id AS ref_sub FROM catalog.subservices ORDER BY id LIMIT 1 \gset
INSERT INTO auth.addresses (user_id, address_type, house_no_building, address_line_1,
  area_locality, city, district, state, country, pincode, latitude, longitude,
  formatted_address, is_verified, is_default)
VALUES (:'ref_user'::uuid, 'Home', 'G4A', 'G4A evidence line', 'evidence', 'Bengaluru',
  'Bengaluru', 'KA', 'IN', '560001', 12.97, 77.59, 'G4A evidence address', false, false)
RETURNING id \gset addr_
INSERT INTO booking.bookings (booking_id, user_id, subservice_id, address_id,
  scheduled_at, booking_time, status, payment_status, finance_status,
  service_price, payable_amount, payment_method)
VALUES ('G4A-EV-3-' || gen_random_uuid()::text, :'ref_user'::uuid, :'ref_sub'::uuid,
  :'addr_id'::uuid, NOW(), '12:00', 'in_progress', 'completed', 'pending',
  600, 600, 'prepaid')
RETURNING id \gset rb_

\echo >>> a scope_change amendment WITHOUT its server-priced snapshot is refused (065 CHECK):
SAVEPOINT sp_nosnap;
INSERT INTO booking.booking_amendments (booking_id, kind, status, delta_amount)
VALUES (:'rb_id'::uuid, 'scope_change', 'customer_approved', -200);
ROLLBACK TO sp_nosnap;

\echo >>> a valid scope_change amendment row (priced proposed_snapshot present) is accepted:
INSERT INTO booking.booking_amendments (booking_id, kind, status, delta_amount, proposed_snapshot)
VALUES (:'rb_id'::uuid, 'scope_change', 'customer_approved', -200, '{"evidence": true}'::jsonb)
RETURNING id \gset am_

\echo >>> first obligation write (repo SQL: Math.abs(delta), ON CONFLICT amendment_id DO NOTHING):
INSERT INTO booking.booking_amendment_refunds (amendment_id, booking_id, amount, status, reason, idempotency_key)
VALUES (:'am_id'::uuid, :'rb_id'::uuid, abs(-200), 'pending', 'scope_change_reduction', :'am_id' || ':SCOPE_REFUND')
ON CONFLICT (amendment_id) DO NOTHING
RETURNING id, amount, status, idempotency_key;

\echo >>> replayed apply - expect INSERT 0 0 (no second obligation):
INSERT INTO booking.booking_amendment_refunds (amendment_id, booking_id, amount, status, reason, idempotency_key)
VALUES (:'am_id'::uuid, :'rb_id'::uuid, abs(-200), 'pending', 'scope_change_reduction', :'am_id' || ':SCOPE_REFUND')
ON CONFLICT (amendment_id) DO NOTHING
RETURNING id;

\echo >>> negative amounts are refused by the table itself (CHECK):
INSERT INTO booking.booking_amendment_refunds (amendment_id, booking_id, amount, status, reason)
VALUES (gen_random_uuid(), :'rb_id'::uuid, -200, 'pending', 'must-fail');

ROLLBACK;
\echo (section 3 ROLLED BACK)

\echo ''
\echo '--- 4. applyScopeChange CAS: wrong version writes 0 rows, right version writes exactly once ---'
BEGIN;
SELECT id AS ref_user FROM auth.users ORDER BY created_at LIMIT 1 \gset
SELECT id AS ref_sub FROM catalog.subservices ORDER BY id LIMIT 1 \gset
INSERT INTO auth.addresses (user_id, address_type, house_no_building, address_line_1,
  area_locality, city, district, state, country, pincode, latitude, longitude,
  formatted_address, is_verified, is_default)
VALUES (:'ref_user'::uuid, 'Home', 'G4A', 'G4A evidence line', 'evidence', 'Bengaluru',
  'Bengaluru', 'KA', 'IN', '560001', 12.97, 77.59, 'G4A evidence address', false, false)
RETURNING id \gset addr_
INSERT INTO booking.bookings (booking_id, user_id, subservice_id, address_id,
  scheduled_at, booking_time, status, payment_status, finance_status,
  service_price, payable_amount, payment_method)
VALUES ('G4A-EV-4-' || gen_random_uuid()::text, :'ref_user'::uuid, :'ref_sub'::uuid,
  :'addr_id'::uuid, NOW(), '12:00', 'in_progress', 'completed', 'pending',
  600, 600, 'prepaid')
RETURNING id, version \gset cs_
SELECT :'cs_id' AS booking, :cs_version AS live_version, 600 AS payable_before;

\echo >>> CAS with a WRONG expected version - expect UPDATE 0 (loser of the race):
UPDATE booking.bookings
SET service_price = service_price + (-200), payable_amount = payable_amount + (-200),
    amended_at = NOW(), version = version + 1, updated_at = NOW()
WHERE id = :'cs_id'::uuid
  AND version = :cs_version + 999
  AND status NOT IN ('completed','service_completed','cancelled','rejected','expired','unassigned_timeout','no_availability')
RETURNING version;

\echo >>> CAS with the CORRECT version - expect UPDATE 1:
UPDATE booking.bookings
SET service_price = service_price + (-200), payable_amount = payable_amount + (-200),
    amended_at = NOW(), version = version + 1, updated_at = NOW()
WHERE id = :'cs_id'::uuid
  AND version = :cs_version
  AND status NOT IN ('completed','service_completed','cancelled','rejected','expired','unassigned_timeout','no_availability')
RETURNING version, payable_amount;

\echo >>> immediate retry with the OLD version - expect UPDATE 0 (version already bumped, money moves once):
UPDATE booking.bookings
SET service_price = service_price + (-200), payable_amount = payable_amount + (-200),
    amended_at = NOW(), version = version + 1, updated_at = NOW()
WHERE id = :'cs_id'::uuid
  AND version = :cs_version
  AND status NOT IN ('completed','service_completed','cancelled','rejected','expired','unassigned_timeout','no_availability')
RETURNING version;

ROLLBACK;
\echo (section 4 ROLLED BACK)

\echo ''
\echo '=== GATE 4A EVIDENCE COMPLETE (all fixtures rolled back; live DB unchanged) ==='

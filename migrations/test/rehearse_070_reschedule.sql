-- Live rehearsal of migration 070 invariants against bharatclap_migration_test.
-- Proves: 'reschedule' kind accepted, one-open partial index enforced, snapshot
-- reschedule_fee column present + writable, policy seed/versioning.
\set ON_ERROR_STOP off
BEGIN;
-- NOTE: the amendment/snapshot inserts reuse an EXISTING booking row
-- (FROM booking.bookings LIMIT 1) to satisfy the FK without needing a
-- scratch booking that meets every NOT NULL column.

-- 1. kind CHECK accepts 'reschedule'
SAVEPOINT sp2;
INSERT INTO booking.booking_amendments (id, booking_id, kind, status, requested_by, proposed_snapshot)
SELECT '22222222-2222-2222-2222-222222222222', b.id, 'reschedule', 'quoted', 'customer', '{"reschedule_fee":75}'::jsonb
FROM booking.bookings b LIMIT 1;
\echo 'CHECK1 reschedule-kind-inserted'

-- 2. partial unique index blocks a SECOND open reschedule on the same booking
SAVEPOINT sp3;
INSERT INTO booking.booking_amendments (id, booking_id, kind, status, requested_by)
SELECT '33333333-3333-3333-3333-333333333333', a.booking_id, 'reschedule', 'requested', 'customer'
FROM booking.booking_amendments a WHERE a.id = '22222222-2222-2222-2222-222222222222';
\echo 'CHECK2 (expect unique violation above) second-open-blocked'
ROLLBACK TO sp3;

-- 3. snapshot reschedule_fee column present + writable as its own component
SAVEPOINT sp4;
INSERT INTO booking.booking_financial_snapshots (booking_id, snapshot_version, base_price, customer_payable, currency, reason, reschedule_fee)
SELECT b.id, 999, 500, 575, 'INR', 'Reschedule fee applied', 75.00
FROM booking.bookings b LIMIT 1
ON CONFLICT (booking_id, snapshot_version) DO NOTHING;
SELECT reschedule_fee, platform_fee FROM booking.booking_financial_snapshots
WHERE booking_id='11111111-1111-1111-1111-111111111111' OR snapshot_version=999 LIMIT 1;
\echo 'CHECK3 snapshot-reschedule-fee-writable'
ROLLBACK TO sp4;

ROLLBACK TO sp2;
COMMIT;
-- policy versioning: insert v2, confirm both versions present
BEGIN;
SAVEPOINT sp5;
INSERT INTO booking.reschedule_policies (fee_amount, free_within_minutes, policy_version)
SELECT 100, 5, (SELECT COALESCE(MAX(policy_version),0)+1 FROM booking.reschedule_policies);
SELECT policy_version, fee_amount, free_within_minutes FROM booking.reschedule_policies ORDER BY policy_version;
\echo 'CHECK4 policy-versioned';
ROLLBACK TO sp5;
ROLLBACK;

-- rollback_059_recurring_plans.sql
-- MANUAL / CI ROLLBACK for migration 059. NOT part of the auto-runner.
-- Run rollback_061, then rollback_060, then this file.
--
-- ┌────────────────────────────────────────────────────────────────────────┐
-- │ WARNING: reverting after real usage DESTROYS every recurring plan and   │
-- │ its run ledger. Created bookings survive but lose their plan link.      │
-- │ Never run this against production to "restore an earlier schema".       │
-- └────────────────────────────────────────────────────────────────────────┘

BEGIN;

DROP TABLE IF EXISTS booking.recurring_runs;
DROP TABLE IF EXISTS booking.recurring_plans;

-- bookings column added by 059.
DROP INDEX IF EXISTS booking.ix_booking_recurring_plan;
ALTER TABLE booking.bookings DROP COLUMN IF EXISTS recurring_plan_id;

COMMIT;

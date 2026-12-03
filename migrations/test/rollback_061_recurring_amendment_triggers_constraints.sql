-- rollback_061_recurring_amendment_triggers_constraints.sql
-- MANUAL / CI ROLLBACK for migration 061. NOT part of the auto-runner.
--
-- ┌────────────────────────────────────────────────────────────────────────┐
-- │ WARNING: reverting after real usage DESTROYS recurring plans,           │
-- │ amendment history and parent/child booking relationships. Never run     │
-- │ this against production to "restore an earlier schema". Run it only    │
-- │ immediately after a failed 061 apply, or against a disposable test DB. │
-- └────────────────────────────────────────────────────────────────────────┘

BEGIN;

-- Cross-schema FKs (reverse of 061)
ALTER TABLE booking.booking_amendment_payments DROP CONSTRAINT IF EXISTS fk_amendment_payment_booking;
ALTER TABLE booking.booking_amendments         DROP CONSTRAINT IF EXISTS fk_amendment_child_booking;
ALTER TABLE booking.booking_amendments         DROP CONSTRAINT IF EXISTS fk_amendment_subservice;
ALTER TABLE booking.bookings                   DROP CONSTRAINT IF EXISTS fk_booking_recurring_plan;
ALTER TABLE booking.recurring_plans            DROP CONSTRAINT IF EXISTS fk_recurring_plan_address;
ALTER TABLE booking.recurring_plans            DROP CONSTRAINT IF EXISTS fk_recurring_plan_subservice;
ALTER TABLE booking.recurring_plans            DROP CONSTRAINT IF EXISTS fk_recurring_plan_user;

-- Immutability + updated_at triggers (functions are left in place; they are
-- owned by 009/010 and shared by other tables)
DROP TRIGGER IF EXISTS trg_immutable_booking_amendment_events ON booking.booking_amendment_events;
DROP TRIGGER IF EXISTS trg_updated_amendment_payments           ON booking.booking_amendment_payments;
DROP TRIGGER IF EXISTS trg_updated_booking_amendments           ON booking.booking_amendments;
DROP TRIGGER IF EXISTS trg_updated_recurring_runs               ON booking.recurring_runs;
DROP TRIGGER IF EXISTS trg_updated_recurring_plans              ON booking.recurring_plans;

COMMIT;

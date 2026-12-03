-- rollback_060_booking_amendments.sql
-- MANUAL / CI ROLLBACK for migration 060. NOT part of the auto-runner.
-- Run rollback_061 first (it drops the triggers/FKs that reference these
-- tables), then this file, then rollback_059.
--
-- ┌────────────────────────────────────────────────────────────────────────┐
-- │ WARNING: reverting after real usage DESTROYS amendment history,         │
-- │ amendment payment adjustments and parent/child booking relationships.   │
-- │ Never run this against production to "restore an earlier schema".       │
-- └────────────────────────────────────────────────────────────────────────┘

BEGIN;

-- FK-safe drop order: children before parent.
DROP TABLE IF EXISTS booking.booking_amendment_payments;
DROP TABLE IF EXISTS booking.booking_amendment_events;
DROP TABLE IF EXISTS booking.booking_amendments;

-- bookings columns added by 060.
DROP INDEX IF EXISTS booking.ix_bookings_parent;
ALTER TABLE booking.bookings DROP CONSTRAINT IF EXISTS bookings_booking_kind_check;
ALTER TABLE booking.bookings DROP COLUMN IF EXISTS amended_at;
ALTER TABLE booking.bookings DROP COLUMN IF EXISTS booking_kind;
ALTER TABLE booking.bookings DROP COLUMN IF EXISTS parent_booking_id;

COMMIT;

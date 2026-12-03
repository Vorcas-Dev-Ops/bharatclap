-- 069_amendment_status_event_width.sql
-- BharatClap PostgreSQL Migration — Fix latent VARCHAR width defect in 060
-- Owner: booking-service
--
-- DEFECT (found by the Gate 4A real-DB rehearsal, dump/g4a-real-db-evidence.log):
-- 060 declared booking_amendments.status and booking_amendment_events.event as
-- VARCHAR(16) while their own CHECK lists / lifecycle use 17-character values
-- ('customer_approved', 'customer_declined', 'provider_rejected'). Any INSERT or
-- UPDATE writing those values fails with:
--   "value too long for type character varying(16)"
-- This blocks the extend-time approve flow (pre-existing, live everywhere) and
-- the Gate 4A scope-change approve/decline/reject flow.
--
-- FIX: widen both columns to VARCHAR(24) — a no-metadata rewrite for varchar
-- length increases in Postgres. CHECK constraints are untouched (they list
-- values, not widths). Guarded so re-running is a no-op.
--
-- This migration never modifies 060 (already applied; checksum-locked).

BEGIN;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'booking' AND table_name = 'booking_amendments'
      AND column_name = 'status' AND character_maximum_length < 24
  ) THEN
    ALTER TABLE booking.booking_amendments
      ALTER COLUMN status TYPE VARCHAR(24);
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'booking' AND table_name = 'booking_amendment_events'
      AND column_name = 'event' AND character_maximum_length < 24
  ) THEN
    ALTER TABLE booking.booking_amendment_events
      ALTER COLUMN event TYPE VARCHAR(24);
  END IF;
END $$;

COMMIT;

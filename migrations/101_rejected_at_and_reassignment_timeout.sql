-- 101_rejected_at_and_reassignment_timeout.sql
-- Tracks when a booking was rejected so the timeout worker can auto-cancel
-- if no replacement provider is found within the configured window.
--
-- REJECTED_REASSIGNMENT_TIMEOUT_MINUTES (default 15) controls how long the
-- system searches for a replacement before cancelling with a full refund.

ALTER TABLE booking.bookings
    ADD COLUMN IF NOT EXISTS rejected_at TIMESTAMPTZ;

-- Partial index: only rows that are still searching after rejection
CREATE INDEX IF NOT EXISTS ix_booking_rejected_pending_reassign
    ON booking.bookings (rejected_at ASC)
    WHERE rejected_at IS NOT NULL
      AND status = 'provider_searching'
      AND deleted_at IS NULL;

-- Add 'reason' column to lead_refund_outbox (referenced by controllers but
-- missing from the original 003_booking.sql definition).
ALTER TABLE booking.lead_refund_outbox
    ADD COLUMN IF NOT EXISTS reason TEXT;

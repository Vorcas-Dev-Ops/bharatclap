-- 063_recurring_per_occurrence_price.sql
-- BharatClap PostgreSQL Migration — Per-occurrence price approval
--   + refunds.status CHECK repair
-- Owner: booking-service / payment owner
--
-- Design correction from the release audit: confirming an over-cap
-- occurrence used to raise the PLAN's max_authorized_price via GREATEST(),
-- silently authorizing every future occurrence at the new higher price.
-- Approval must be scoped to the single occurrence that was parked.
--
--   * recurring_runs.price_approved_for_occurrence: set when the customer
--     confirms the held computed_price for THIS run. The worker's price
--     guard skips the hold while the flag is true, so the re-queued run
--     fulfils without touching the plan-level cap.
--   * Changing max_authorized_price permanently stays a separate, explicit
--     customer action (plan create/update endpoints) — never a side effect
--     of an occurrence confirmation.
--
-- Additive only; existing rows default to FALSE (no parked run is released
-- by this migration — each still requires its own confirmation).
--
-- The refunds CHECK widening repairs a live drift: razorpayRefundService
-- writes status='PENDING_GATEWAY' after a successful gateway call, but the
-- constraint never included that value, so every poller-driven refund died
-- on a 23514. Amendment delta refunds (P0-2) rely on the same column, so
-- the repair rides this migration.

BEGIN;

ALTER TABLE booking.recurring_runs
    ADD COLUMN IF NOT EXISTS price_approved_for_occurrence BOOLEAN NOT NULL DEFAULT FALSE;

-- ── refunds: widen status CHECK to cover PENDING_GATEWAY ───────────
ALTER TABLE payment.refunds
    DROP CONSTRAINT IF EXISTS refunds_status_check;
ALTER TABLE payment.refunds
    ADD CONSTRAINT refunds_status_check
    CHECK (status IN (
        'REQUESTED', 'APPROVED', 'PROCESSING',
        'COMPLETED', 'FAILED', 'REJECTED',
        'PARTIALLY_COMPLETED', 'PENDING_GATEWAY', 'REVERSED', 'EXPIRED'
    ));

COMMIT;

-- rollback_063_recurring_per_occurrence_price.sql
-- MANUAL / CI ROLLBACK for migration 063. NOT part of the auto-runner.
--
-- ┌────────────────────────────────────────────────────────────────────────┐
-- │ WARNING: drops price_approved_for_occurrence. Any run parked in        │
-- │ AWAITING_PRICE_APPROVAL that was confirmed through the per-occurrence   │
-- │ flag will re-park on the next claim (the plan cap was never raised).    │
-- │ The refunds CHECK is only reverted when no PENDING_GATEWAY row exists,  │
-- │ so rolling back can never strand in-flight refund records.              │
-- │ Run only immediately after a failed 063 apply, or on a test DB.         │
-- └────────────────────────────────────────────────────────────────────────┘

BEGIN;

-- ── recurring_runs: drop the per-occurrence approval flag ──────────
ALTER TABLE booking.recurring_runs
    DROP COLUMN IF EXISTS price_approved_for_occurrence;

-- ── refunds: restore the pre-063 status CHECK (005 definition) ─────
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM payment.refunds WHERE status = 'PENDING_GATEWAY') THEN
        RAISE EXCEPTION 'rollback blocked: PENDING_GATEWAY refunds exist; reconcile them first';
    END IF;

    ALTER TABLE payment.refunds
        DROP CONSTRAINT IF EXISTS refunds_status_check;
    ALTER TABLE payment.refunds
        ADD CONSTRAINT refunds_status_check
        CHECK (status IN (
            'REQUESTED', 'APPROVED', 'PROCESSING',
            'COMPLETED', 'FAILED', 'REJECTED',
            'PARTIALLY_COMPLETED', 'REVERSED', 'EXPIRED'
        ));
END $$;

COMMIT;

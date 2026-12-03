-- rollback_062_recurring_finalization.sql
-- MANUAL / CI ROLLBACK for migration 062. NOT part of the auto-runner.
--
-- ┌────────────────────────────────────────────────────────────────────────┐
-- │ WARNING: reverting after real usage DESTROYS the separated             │
-- │ scheduled/done counters, the AWAITING_PRICE_APPROVAL state (any run    │
-- │ still parked in it will violate the tightened CHECK and be dropped),   │
-- │ and the persisted computed-price / confirmation audit columns. Never   │
-- │ run this against production to "restore an earlier schema".            │
-- └────────────────────────────────────────────────────────────────────────┘
--
-- Before running this, resolve every AWAITING_PRICE_APPROVAL run to a legacy
-- terminal state so the CHECK re-tightening succeeds:
--   UPDATE booking.recurring_runs
--     SET status='SKIPPED', reason=COALESCE(reason,'price_hold_reverted')
--     WHERE status='AWAITING_PRICE_APPROVAL';

BEGIN;

-- ── recurring_runs: restore the pre-062 shape ───────────────────
ALTER TABLE booking.recurring_runs
    DROP COLUMN IF EXISTS price_confirmed_by,
    DROP COLUMN IF EXISTS price_confirmed_at,
    DROP COLUMN IF EXISTS computed_price,
    DROP COLUMN IF EXISTS max_attempts;

ALTER TABLE booking.recurring_runs
    DROP CONSTRAINT IF EXISTS recurring_runs_status_check;
ALTER TABLE booking.recurring_runs
    ADD CONSTRAINT recurring_runs_status_check
    CHECK (status IN ('PENDING', 'PROCESSING', 'CREATED', 'SKIPPED', 'FAILED'));

-- ── recurring_plans: drop the separated counters ────────────────
ALTER TABLE booking.recurring_plans
    DROP CONSTRAINT IF EXISTS recurring_plans_scheduled_within_total;
ALTER TABLE booking.recurring_plans
    DROP CONSTRAINT IF EXISTS recurring_plans_done_within_scheduled;
ALTER TABLE booking.recurring_plans
    DROP COLUMN IF EXISTS occurrences_scheduled;

COMMIT;

-- 062_recurring_finalization.sql
-- BharatClap PostgreSQL Migration — Recurring blocker corrections
-- Owner: booking-service
--
-- Closes the residual gaps raised at pre-release review:
--
--   Blocker 2: `occurrences_done` used to conflate "scheduled" (registration
--     advanced next_run_at) with "fulfilled" (a booking was actually created).
--     A plan could reach status='completed' while its runs were still
--     PENDING / PROCESSING / FAILED-retryable / AWAITING_PRICE_APPROVAL,
--     because the counter incremented at registration. This splits the two:
--       occurrences_scheduled -> bumped at registration (caps how many runs enqueue)
--       occurrences_done      -> bumped at CREATED (real bookings)
--     A plan is completed only when scheduled==total AND no open run remains.
--
--   Blocker 3: an occurrence whose freshly-computed price exceeds
--     max_authorized_price was marked SKIPPED (terminal). That is wrong — the
--     customer should be able to CONFIRM the new price and continue. New
--     status AWAITING_PRICE_APPROVAL parks the run; computed_price remembers
--     the held amount so the confirmation endpoint can act on it without
--     re-pricing. A customer confirm/resume flips the run back to PENDING.
--
--   P1 permanent-failure handling: recurring_runs is given an `attempt_count`
--     ceiling expressed via the max_attempts column so a persistently-failing
--     occurrence stops burning worker cycles instead of retrying forever.
--
-- All changes are additive or CHECK-widening; no existing row is invalidated.

BEGIN;

-- ── recurring_plans: separate scheduled vs done counters ──────────
ALTER TABLE booking.recurring_plans
    ADD COLUMN IF NOT EXISTS occurrences_scheduled INT NOT NULL DEFAULT 0;

-- The prior done<=total CHECK still holds; also enforce scheduled<=total when
-- total is set, and done<=scheduled (a fulfilled occurrence is always scheduled).
ALTER TABLE booking.recurring_plans
    DROP CONSTRAINT IF EXISTS recurring_plans_scheduled_within_total;
ALTER TABLE booking.recurring_plans
    ADD CONSTRAINT recurring_plans_scheduled_within_total
    CHECK (occurrences_scheduled <= COALESCE(total_occurrences, occurrences_scheduled));

ALTER TABLE booking.recurring_plans
    DROP CONSTRAINT IF EXISTS recurring_plans_done_within_scheduled;
ALTER TABLE booking.recurring_plans
    ADD CONSTRAINT recurring_plans_done_within_scheduled
    CHECK (occurrences_done <= occurrences_scheduled);

-- Backfill: every existing run row counts as scheduled. Plans that had
-- occurrences_done N before this migration already advanced by N; align them
-- so both counters start from the actual ledger state (safety net: only
-- when scheduled is currently 0 — first apply).
UPDATE booking.recurring_plans p
SET occurrences_scheduled = sub.scheduled
FROM (
    SELECT plan_id,
           COUNT(*)::int AS scheduled
    FROM booking.recurring_runs
    GROUP BY plan_id
) sub
WHERE p.id = sub.plan_id
  AND p.occurrences_scheduled = 0;

-- ── recurring_runs: widen status CHECK for price-approval hold ───
ALTER TABLE booking.recurring_runs
    DROP CONSTRAINT IF EXISTS recurring_runs_status_check;
ALTER TABLE booking.recurring_runs
    ADD CONSTRAINT recurring_runs_status_check
    CHECK (status IN (
        'PENDING', 'PROCESSING', 'CREATED', 'SKIPPED', 'FAILED',
        'AWAITING_PRICE_APPROVAL'
    ));

-- Persist the held price so the customer-facing confirmation can show the
-- exact number without re-quoting, and so a worker restart cannot drift it.
ALTER TABLE booking.recurring_runs
    ADD COLUMN IF NOT EXISTS computed_price NUMERIC(12,2);

-- Permanent-failure cap: attempt_count > max_attempts => terminal SKIPPED
-- (reason='permanent_failure'). Default 8 keeps exponential backoff bounded
-- at ~2h/attempt.
ALTER TABLE booking.recurring_runs
    ADD COLUMN IF NOT EXISTS max_attempts INT NOT NULL DEFAULT 8
    CHECK (max_attempts > 0);

-- Claim scan now also needs to filter AWAITING_PRICE_APPROVAL out of the due
-- set (they are NOT retryable on the schedule; only a customer action can
-- requeue them). Index already covers status, so the extra enum value does
-- not require a schema-level index change.

-- ── recurring_runs: audit who confirmed a held price ──────────────
ALTER TABLE booking.recurring_runs
    ADD COLUMN IF NOT EXISTS price_confirmed_by UUID,
    ADD COLUMN IF NOT EXISTS price_confirmed_at TIMESTAMPTZ;

COMMIT;

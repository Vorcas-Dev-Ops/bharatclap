-- 090_dispatch_enforcement_daily_limit.sql
-- BharatClap Migration — daily booking quota, ranking configuration and the
-- assignment-ledger support the quota depends on.
--
-- WHY THIS EXISTS
-- ---------------
-- A provider must not be able to take an unbounded number of bookings in one
-- day, and the limit must be impossible to bypass by cancelling:
--
--   * The count comes from the APPEND-ONLY ledger booking.assignment_history,
--     not from booking.bookings. Six different code paths (slot-conflict
--     rollback, unassign compensation, slot-hold expiry, booking timeout,
--     partner release and re-book cancel) null booking.bookings.provider_id, so
--     a booking-based count would lose the slot exactly when a partner is
--     released. The ledger survives every one of them.
--   * A booking that was ASSIGNED and later cancelled still counts. Cancelling
--     must not release the slot.
--   * An OFFER (provider.job_requests in 'pending') never counts. The count
--     changes only when the assignment transaction commits, because the ledger
--     row is written inside that transaction.
--   * The day boundary is the IST calendar day, computed by the DATABASE clock
--     (NOW() AT TIME ZONE 'Asia/Kolkata'), so the provider-service candidate
--     filter and the booking-service authoritative gate can never disagree.
--
-- INVARIANTS (enforced in code, recorded here so they are not undone):
--   * Admin manual assignment is NOT blocked by this limit. It requires an
--     explicit, separately permissioned override (bookings.assign_override plus
--     a reason) and is recorded in the ledger as daily_limit_override = TRUE.
--   * The existing assignment_history.override_used flag covers the HARD
--     assignment gate. It is NOT the same thing and does NOT bypass this
--     limit, so the two bypasses stay distinguishable in the audit trail.
--   * No counter table is created: a counter needs decrement logic that can be
--     missed on the six un-assign paths, and the ledger already holds the
--     truth.
--
-- The global dispatch-settings audit table and the subscription-eligibility
-- switch were delivered by migration 088; the per-partner dispatch pause by
-- migration 089. This migration only adds what the daily quota and the
-- ranking need.

BEGIN;

-- ── 1. Assignment-ledger support ────────────────────────────────────────────
-- Distinguishes "bypassed the daily quota" from the pre-existing
-- override_used flag, which covers the hard assignment gate.
ALTER TABLE booking.assignment_history
    ADD COLUMN IF NOT EXISTS daily_limit_override BOOLEAN NOT NULL DEFAULT FALSE;

COMMENT ON COLUMN booking.assignment_history.daily_limit_override IS
    'TRUE when the assignment was allowed past the daily booking limit by an explicit admin override (requires bookings.assign_override plus a reason).';

-- ── 2. Indexes for the quota and ranking queries ────────────────────────────
-- The ledger read is already covered by ix_assignment_provider
-- (booking.assignment_history (to_provider_id, created_at DESC), migration 050).
--
-- The reconciliation term reads bookings by provider + assignment timestamp.
CREATE INDEX IF NOT EXISTS ix_bookings_provider_assigned_at
    ON booking.bookings (provider_id, assigned_at DESC)
    WHERE deleted_at IS NULL AND provider_id IS NOT NULL;

-- The workload signal reads the partner's currently open bookings.
CREATE INDEX IF NOT EXISTS ix_bookings_provider_status
    ON booking.bookings (provider_id, status)
    WHERE deleted_at IS NULL AND provider_id IS NOT NULL;

-- The acceptance-rate metric groups job_requests by provider + status over the
-- last 30 days.
CREATE INDEX IF NOT EXISTS ix_job_requests_provider_status_created
    ON provider.job_requests (provider_id, status, created_at DESC);

-- ── 3. Cross-schema grant ───────────────────────────────────────────────────
-- Migration 012 granted bharatclap_provider SELECT on booking.bookings only.
-- The provider-service candidate filter must read the SAME ledger the
-- booking-service authoritative gate reads, or the two would disagree.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bharatclap_provider') THEN
    EXECUTE 'GRANT USAGE ON SCHEMA booking TO bharatclap_provider';
    EXECUTE 'GRANT SELECT ON booking.assignment_history TO bharatclap_provider';
    EXECUTE 'GRANT SELECT ON booking.bookings TO bharatclap_provider';
    EXECUTE 'GRANT SELECT ON booking.reviews TO bharatclap_provider';
  END IF;
END $$;

-- ── 4. Settings normalisation (single global row) ───────────────────────────
-- The daily limit and the ranking configuration live in the existing
-- provider.dispatch_settings JSONB row. There is no new table for them.
--
-- `maxJobsPerDay` is REMOVED: it was a dead knob (nothing read it) with a
-- conflicting default of 20 and an admin label that already said "Max Jobs Per
-- Day Per Provider". `dailyBookingLimit` replaces it, so there is exactly one
-- daily-limit concept in the system.
DO $$
DECLARE
  v_row_id   UUID;
BEGIN
  SELECT id INTO v_row_id
    FROM provider.dispatch_settings
   ORDER BY created_at ASC
   LIMIT 1;

  IF v_row_id IS NULL THEN
    INSERT INTO provider.dispatch_settings (id, category_id, settings, created_at, updated_at)
    VALUES (gen_random_uuid(), NULL,
      jsonb_build_object(
        'subscriptionEligibilityEnforcement', 'ACTIVE',
        'dailyBookingLimit', 5,
        'dispatchRankingEnabled', true,
        'distanceWeight', 30,
        'ratingWeight', 25,
        'acceptanceRateWeight', 20,
        'loadBalancingWeight', 10,
        'reviewVolumeWeight', 5,
        'recencyWeight', 5,
        'priorityPackageWeight', 5,
        'ratingPriorMean', 4.0,
        'ratingPriorStrength', 10,
        'acceptancePriorRate', 0.70,
        'acceptancePriorStrength', 10
      ), NOW(), NOW());
  ELSE
    UPDATE provider.dispatch_settings
       SET settings = COALESCE(settings, '{}'::jsonb)
                     || jsonb_build_object(
                          'subscriptionEligibilityEnforcement',
                          COALESCE(settings->>'subscriptionEligibilityEnforcement', 'ACTIVE'),
                          'dailyBookingLimit',
                          COALESCE((settings->>'dailyBookingLimit')::int, 5),
                          'dispatchRankingEnabled',
                          COALESCE((settings->>'dispatchRankingEnabled')::boolean, true),
                          'distanceWeight',
                          COALESCE((settings->>'distanceWeight')::numeric, 30),
                          'ratingWeight',
                          COALESCE((settings->>'ratingWeight')::numeric, 25),
                          'acceptanceRateWeight',
                          COALESCE((settings->>'acceptanceRateWeight')::numeric, 20),
                          'loadBalancingWeight',
                          COALESCE((settings->>'loadBalancingWeight')::numeric, 10),
                          'reviewVolumeWeight',
                          COALESCE((settings->>'reviewVolumeWeight')::numeric, 5),
                          'recencyWeight',
                          COALESCE((settings->>'recencyWeight')::numeric, 5),
                          'priorityPackageWeight',
                          COALESCE((settings->>'priorityPackageWeight')::numeric, 5),
                          'ratingPriorMean',
                          COALESCE((settings->>'ratingPriorMean')::numeric, 4.0),
                          'ratingPriorStrength',
                          COALESCE((settings->>'ratingPriorStrength')::numeric, 10),
                          'acceptancePriorRate',
                          COALESCE((settings->>'acceptancePriorRate')::numeric, 0.70),
                          'acceptancePriorStrength',
                          COALESCE((settings->>'acceptancePriorStrength')::numeric, 10)
                        )
                     - 'maxJobsPerDay',          -- dead knob, superseded by dailyBookingLimit
           updated_at = NOW()
     WHERE id = v_row_id;
  END IF;
END $$;

COMMIT;
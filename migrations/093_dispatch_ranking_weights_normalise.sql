-- 093_dispatch_ranking_weights_normalise.sql
-- BharatClap — normalise the stored dispatch-ranking weight set and drop the
-- dead "maxJobsPerDay" knob.
--
-- WHY THIS EXISTS
-- ---------------
-- Migration 090 introduced the D12 weight set (distance, rating, acceptance
-- rate, load balancing, review volume, recency, priority package) and the
-- `dailyBookingLimit` key. It seeded the two NEW signals with their D12
-- defaults but left the five PRE-EXISTING weights at their old Phase-1
-- values, so a row that already had the old set ended up as:
--
--   distance 40, rating 20, acceptanceRate 20, loadBalancing 15,
--   reviewVolume 5, recency 10, priorityPackage 15      ->  total 125
--
-- D12 requires the weight set to sum to 100, and the admin panel shows a
-- "Total Weight: X%" badge that only reads as valid at 100. A set that sums to
-- 125 also silently over-weights proximity (32 %) and under-weights rating
-- (16 %), which is the opposite of the intended "the five required signals
-- carry 90 % of the score".
--
-- Migration 090 also tried to remove the dead `maxJobsPerDay` knob with
--
--   settings = COALESCE(settings, '{}'::jsonb) || jsonb_build_object(...) - 'maxJobsPerDay'
--
-- which does NOT work: PostgreSQL parses `||` with a HIGHER precedence than
-- the jsonb `-` operator, so the expression is evaluated as
--
--   COALESCE(settings,'{}') || (jsonb_build_object(...) - 'maxJobsPerDay')
--
-- and the removal is applied to the freshly built object (which does not
-- contain the key) instead of to the merged result. The dead knob therefore
-- survived. Migration 090 is already applied and its checksum is recorded, so
-- it cannot be edited; this migration corrects the outcome.
--
-- INVARIANTS
--   * An admin-tuned weight set (one that already sums to 100) is NEVER
--     touched — this migration only repairs a set that does not sum to 100.
--   * `dailyBookingLimit` and the four Bayesian priors are left untouched.
--   * `subscriptionEligibilityEnforcement` is left untouched — it is owned by
--     its own endpoint (Phase 1).
--   * Idempotent: re-running it is a no-op.

BEGIN;

DO $$
DECLARE
  v_row_id   UUID;
  v_settings JSONB;
  v_sum      NUMERIC;
BEGIN
  SELECT id, settings INTO v_row_id, v_settings
    FROM provider.dispatch_settings
   ORDER BY created_at ASC
   LIMIT 1;

  IF v_row_id IS NULL THEN
    RETURN;
  END IF;

  v_settings := COALESCE(v_settings, '{}'::jsonb);

  -- ── 1. Drop the dead knob ──────────────────────────────────────────────
  -- `maxJobsPerDay` is superseded by `dailyBookingLimit` (D5): nothing read
  -- it, its default was 20 and its admin label already said "Max Jobs Per
  -- Day Per Provider". There must be exactly ONE daily-limit concept.
  v_settings := v_settings - 'maxJobsPerDay';

  -- ── 2. Repair the weight set ───────────────────────────────────────────
  v_sum := COALESCE((v_settings->>'distanceWeight')::numeric, 0)
         + COALESCE((v_settings->>'ratingWeight')::numeric, 0)
         + COALESCE((v_settings->>'acceptanceRateWeight')::numeric, 0)
         + COALESCE((v_settings->>'loadBalancingWeight')::numeric, 0)
         + COALESCE((v_settings->>'reviewVolumeWeight')::numeric, 0)
         + COALESCE((v_settings->>'recencyWeight')::numeric, 0)
         + COALESCE((v_settings->>'priorityPackageWeight')::numeric, 0);

  IF v_sum <> 100 THEN
    -- The D12 set: the five required signals carry 90 % of the score.
    v_settings := v_settings || jsonb_build_object(
      'distanceWeight',        30,
      'ratingWeight',          25,
      'acceptanceRateWeight',  20,
      'loadBalancingWeight',   10,
      'reviewVolumeWeight',     5,
      'recencyWeight',          5,
      'priorityPackageWeight',  5
    );
  END IF;

  UPDATE provider.dispatch_settings
     SET settings = v_settings,
         updated_at = NOW()
   WHERE id = v_row_id;
END $$;

COMMIT;

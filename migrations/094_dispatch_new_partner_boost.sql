-- 094_dispatch_new_partner_boost.sql
-- BharatClap — seed the New Partner Boost bands into the dispatch settings.
--
-- WHY THIS EXISTS
-- ---------------
-- A partner with no completed-job reviews starts on the Bayesian priors:
--
--   rating     adjustedRating(0, 0)         = 4.00  -> 80.0 pts
--   acceptance adjustedAcceptanceRate(0, 0) = 0.70  -> 70.0 pts
--   reviews    reviewVolumeScore(0)         = 0     ->  0.0 pts
--
-- which is roughly 20 points below a partner with a 4.8 rating and 200
-- reviews. The New Partner Boost closes that cold-start gap with a flat
-- bonus inside the score:
--
--   0  - 4  genuine completed-job reviews -> +8 points
--   5  - 9  genuine completed-job reviews -> +5 points
--   10 - 19 genuine completed-job reviews -> +2 points
--   20 or more                            ->  no boost
--
-- The boost is a RANKING signal only. It lives inside the 0-100 score, so
-- it can never bypass KYC, GPS, distance, the daily booking quota,
-- availability or the wallet rules, and the D13 ranking kill switch disables
-- it together with every other ranking signal.
--
-- INVARIANTS
--   * The merge happens ONLY when the `newPartnerBoost` key is ABSENT. A
--     configuration an admin has already tuned is never overwritten.
--   * No other setting is touched, and no other row is touched.
--   * Idempotent: re-running it is a no-op.
--
-- NOTE: the review count is the GENUINE completed-job review count — reviews
-- joined to a completed booking, counted with COUNT(DISTINCT r.booking_id) —
-- so a repeated review can never inflate the count and therefore never
-- inflate the boost.

BEGIN;

DO $$
DECLARE
  v_row_id   UUID;
  v_settings JSONB;
BEGIN
  SELECT id, settings INTO v_row_id, v_settings
    FROM provider.dispatch_settings
   ORDER BY created_at ASC
   LIMIT 1;

  IF v_row_id IS NULL THEN
    RETURN;
  END IF;

  v_settings := COALESCE(v_settings, '{}'::jsonb);

  -- Only seed the key when it is absent. An operator-tuned configuration wins.
  IF NOT (v_settings ? 'newPartnerBoost') THEN
    v_settings := v_settings || jsonb_build_object(
      'newPartnerBoost', jsonb_build_object(
        'enabled', TRUE,
        'bands', jsonb_build_array(
          jsonb_build_object('minReviews', 0,  'maxReviews', 4,  'points', 8),
          jsonb_build_object('minReviews', 5,  'maxReviews', 9,  'points', 5),
          jsonb_build_object('minReviews', 10, 'maxReviews', 19, 'points', 2)
        )
      )
    );

    UPDATE provider.dispatch_settings
       SET settings = v_settings,
           updated_at = NOW()
     WHERE id = v_row_id;
  END IF;
END $$;

COMMIT;

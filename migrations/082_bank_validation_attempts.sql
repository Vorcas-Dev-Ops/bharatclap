-- 082_bank_validation_attempts.sql
-- Stop the stuck-bank-verification recheck from retrying forever, and make a
-- held payout visible exactly once:
--  * count penny-drop re-validation attempts and remember when the last one
--    was made, so the recheck job can back off (30m / 2h / 12h) and then stop  
--  * flag the row as needing manual attention with a reason an admin can read 
--  * stamp the first payout hold per settlement so the provider is notified
--    once, not on every cron sweep
--
-- 081 is taken by support tickets, so this ships as 082.

ALTER TABLE provider.provider_bank_details
  ADD COLUMN IF NOT EXISTS validation_attempt_count INTEGER NOT NULL DEFAULT 0;

ALTER TABLE provider.provider_bank_details
  ADD COLUMN IF NOT EXISTS last_validation_attempt_at TIMESTAMPTZ;

ALTER TABLE provider.provider_bank_details
  ADD COLUMN IF NOT EXISTS manual_attention_required BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE provider.provider_bank_details
  ADD COLUMN IF NOT EXISTS manual_attention_reason TEXT;

-- Existing UNDER_REVIEW rows start with a fresh attempt budget after deploy, so
-- a verification that already burned retries on the old logic does not expire
-- immediately. Nothing else needs backfilling: the new columns default to
-- 0 / NULL / false, which is exactly "no attempts recorded yet".

-- Every payout attempt on a settlement can be held for unverified bank details;
-- the notification must fire only on the first hold of that settlement.        
ALTER TABLE provider.provider_settlements
  ADD COLUMN IF NOT EXISTS payout_hold_notified_at TIMESTAMPTZ;

-- Guard the counter shape the job relies on. Named and dropped first so the
-- file stays re-runnable.
ALTER TABLE provider.provider_bank_details
  DROP CONSTRAINT IF EXISTS provider_bank_details_attempt_count_check;
ALTER TABLE provider.provider_bank_details
  ADD CONSTRAINT provider_bank_details_attempt_count_check
  CHECK (validation_attempt_count >= 0);

-- The admin bank-hold report reads manual-attention rows and their reason; the
-- recheck scan itself is already served by ix_settlement_payout (partial,
-- status = 'ready_for_payout') plus the providers join, so no new index here.

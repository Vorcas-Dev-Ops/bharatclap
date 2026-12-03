-- 080_bank_verification.sql
-- RazorpayX bank-details verification hardening:
--  * persist the penny-drop validation id so webhook/recheck can correlate
--  * store the failure reason shown to the provider
--  * timestamp user-initiated bank detail changes for the anti-takeover cooldown

ALTER TABLE provider.provider_bank_details
  ADD COLUMN IF NOT EXISTS razorpay_validation_id TEXT;

ALTER TABLE provider.provider_bank_details
  ADD COLUMN IF NOT EXISTS failure_reason TEXT;

ALTER TABLE provider.provider_bank_details
  ADD COLUMN IF NOT EXISTS details_changed_at TIMESTAMPTZ;

-- Backfill cooldown anchor from the last row update so existing providers
-- are not blocked (nor instantly exempt) after deploy.
UPDATE provider.provider_bank_details
   SET details_changed_at = updated_at
 WHERE details_changed_at IS NULL;

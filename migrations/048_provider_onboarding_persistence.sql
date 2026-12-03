-- 048_provider_onboarding_persistence.sql
-- Persist partner onboarding evidence that was previously dropped by PUT /api/providers/me:
-- service areas, Aadhaar last-4 (masked, DPDP-safe) and verification document URLs.
-- Without these columns the app's AuthGate could never restore the "under review"
-- state after a restart, because GET /api/providers/me had nothing to return.

ALTER TABLE provider.providers ADD COLUMN IF NOT EXISTS service_locations JSONB DEFAULT '[]'::jsonb;
ALTER TABLE provider.providers ADD COLUMN IF NOT EXISTS aadhaar_last4 VARCHAR(4);
ALTER TABLE provider.providers ADD COLUMN IF NOT EXISTS verification_docs JSONB DEFAULT '{}'::jsonb;

-- Lookup for admin review of submitted KYC evidence
CREATE INDEX IF NOT EXISTS ix_provider_verification_docs
  ON provider.providers USING GIN (verification_docs)
  WHERE deleted_at IS NULL;

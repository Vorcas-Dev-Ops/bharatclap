-- 049_kyc_rejection_reason.sql
-- Admin rejections sent the reason only inside the notification body, so
-- GET /api/providers/me had nothing to return and the Partner app's rejected
-- screen always fell back to a generic message. Persist it on the provider row.

ALTER TABLE provider.providers ADD COLUMN IF NOT EXISTS kyc_rejection_reason TEXT;

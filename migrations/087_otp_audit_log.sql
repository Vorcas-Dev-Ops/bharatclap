-- 087_otp_audit_log.sql
-- BharatClap Migration — centralized OTP audit log (auth-service / auth)
--
-- WHY THIS EXISTS
-- ---------------
-- Support and security need one traceable record of every OTP issued to the
-- customer web app and the partner/provider app: who it went to, for what
-- purpose, over which channel, what the SMS provider finally answered, and how
-- the challenge ended (verified / failed / locked / expired). That data already
-- lives in auth.otp_challenges (migration 079 added the delivery columns) — this
-- migration only adds the two non-sensitive things the audit view is missing:
--
--   * correlation_id  — the originating request's correlation id, so one
--                       "no OTP arriving" ticket can be followed across the
--                       issue → delivery → verify hops. It is a random UUID /
--                       opaque handle, NEVER the code, so it is safe to store.
--   * created_at index — the log and the retention sweep both filter/order on
--                       created_at; without an index every read is a full scan.
--
-- SECURITY INVARIANTS (enforced in code, recorded here so they are not undone):
--   * The raw OTP is NEVER stored. Only otp_hash (peppered HMAC) exists. This
--     migration adds no plaintext column and must never gain one.
--   * The read path masks the identifier and sanitizes provider payloads.
--   * Access to the log is admin-gated and itself written to
--     auth.admin_activity_logs.
--   * Retention: stale challenges are purged by the auth-service sweeper
--     (OTP_LOG_RETENTION_DAYS, default 90). ix_otp_created serves that delete.

BEGIN;

ALTER TABLE auth.otp_challenges
    ADD COLUMN IF NOT EXISTS correlation_id TEXT;

-- Range scans / ordering for the audit log and the retention purge.
CREATE INDEX IF NOT EXISTS ix_otp_created
    ON auth.otp_challenges (created_at DESC);

-- The most common audit filter is "one audience, newest first" (customer web vs
-- partner/provider), so keep the audience column ahead of the timestamp.
CREATE INDEX IF NOT EXISTS ix_otp_role_created
    ON auth.otp_challenges (role, created_at DESC);

COMMIT;

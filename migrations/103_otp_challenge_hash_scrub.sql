-- Migration 103: stop a spent OTP challenge from carrying a recoverable code.
--
-- auth.otp_challenges stores otp_hash = HMAC-SHA256(OTP_PEPPER, "identifier:otp").
-- The pepper lives in the environment, so the hash is only invertible by someone
-- who holds BOTH the hash and the pepper. That is the realistic threat model:
-- a database read role PLUS the deployment environment (an env file, a log, or
-- a backup taken next to that env file).
--
-- Whatever the pepper situation is, the cheap defence is to shorten how long a
-- recoverable hash exists at all. A challenge only matters while it is ACTIVE
-- and unexpired; once it is consumed, locked or expired, the code it protects
-- can no longer be used, so the hash is worth nothing to anyone -- but it
-- stays on disk for the OTP audit retention window (default 90 days).
--
-- This migration therefore:
--
--   1. lets otp_hash be NULL, so a spent challenge can be scrubbed in place
--      while the row itself survives for the admin OTP audit log (which reads
--      the delivery trace, never the hash);
--   2. scrubs every hash that can no longer be used;
--   3. adds the partial index the scrub sweep needs to find them;
--   4. removes SELECT on this one table from the migrator role. The migrator
--      never needs to read OTP hashes, and a role used for cross-schema data
--      migrations is exactly the kind of role that should not hold them.
--
-- The verification TTLs themselves are unchanged (5 minutes for login,
-- registration, password reset and account deletion). What changes is that the
-- hash no longer outlives the challenge by three months.

ALTER TABLE auth.otp_challenges
    ALTER COLUMN otp_hash DROP NOT NULL;

-- One-off scrub of everything that is already spent: consumed, locked, or
-- simply expired. These codes can never be used again, so their hashes are
-- dead weight on disk and in every backup taken from now on.
UPDATE auth.otp_challenges
   SET otp_hash = NULL
 WHERE otp_hash IS NOT NULL
   AND (status <> 'active' OR expires_at <= NOW());

-- Partial index for the scrub sweep: only rows that still carry a hash.
CREATE INDEX IF NOT EXISTS ix_otp_challenges_scrub
    ON auth.otp_challenges (expires_at)
 WHERE otp_hash IS NOT NULL;

-- The migrator role holds SELECT on every auth table (migration 012). It has
-- no reason to read OTP hashes, so that one privilege is withdrawn here.
DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'bharatclap_migrator') THEN
        EXECUTE 'REVOKE SELECT ON auth.otp_challenges FROM bharatclap_migrator';
    END IF;
END
$$;

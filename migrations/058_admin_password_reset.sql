-- 058_admin_password_reset.sql
-- BharatClap Migration — self-service admin credential recovery.
--
-- WHY A DEDICATED TABLE
-- ---------------------
-- `auth.otp_challenges` is keyed on `(identifier, purpose)` with a partial
-- unique index on the active row. An admin's sign-in email can legitimately
-- also be a customer account (and two different admin rows can share a
-- display name), so reusing PASSWORD_RESET there would let a customer reset
-- consume or invalidate an admin's in-flight challenge. A table keyed on
-- `admin_id` keeps the two flows isolated: the customer flow can never touch
-- an admin challenge, and an admin challenge can never satisfy a customer
-- reset.
--
-- SECURITY PROPERTIES
-- -------------------
--   * `otp_hash` stores an HMAC-SHA256 of `email:otp` (see hashOtp in
--     verificationController) — the plaintext code is never persisted.
--   * At most one row is open (`used_at IS NULL`) per admin: issuing a new
--     code marks the previous one used inside the same transaction, so a code
--     cannot be replayed after a resend.
--   * `attempts` caps guessing at 5 per code, and the row is burned on the
--     5th failure rather than left unlockable.
--   * `ON DELETE CASCADE` so deleting an admin removes its challenges.
--
-- The table carries no credential authority of its own: a successful confirm
-- still writes `auth.admins.password_hash` and bumps `token_version`, so every
-- existing session is invalidated and 2FA remains required at sign-in.
--
-- Idempotent: safe to re-run (and safe if it was applied out-of-band before
-- the runner reached it).

BEGIN;

CREATE TABLE IF NOT EXISTS auth.admin_password_resets (
    id              BIGSERIAL PRIMARY KEY,
    admin_id        UUID NOT NULL REFERENCES auth.admins(id) ON DELETE CASCADE,
    otp_hash        TEXT NOT NULL,
    attempts        INTEGER NOT NULL DEFAULT 0,
    expires_at      TIMESTAMPTZ NOT NULL,
    used_at         TIMESTAMPTZ,
    requested_ip    TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT admin_password_resets_attempts_check CHECK (attempts >= 0)
);

-- Lookup path for confirm: newest OPEN challenge for one admin.
CREATE INDEX IF NOT EXISTS admin_pw_reset_open_idx
    ON auth.admin_password_resets (admin_id, id DESC)
    WHERE used_at IS NULL;

-- Housekeeping path: drop expired-and-used rows without a scan.
CREATE INDEX IF NOT EXISTS admin_pw_reset_created_idx
    ON auth.admin_password_resets (created_at);

COMMENT ON TABLE auth.admin_password_resets IS
    'One-time OTP challenges for admin password recovery. Hash only, never the plaintext code.';
COMMENT ON COLUMN auth.admin_password_resets.attempts IS
    'Failed verification count; the challenge is burned (used_at set) on the 5th failure.';

COMMIT;

-- 055_admin_2fa_hardening_and_handover.sql
-- 1. Adds a staging slot for a new TOTP secret so that "change authenticator"
--    never overwrites the live secret before the new device is confirmed.
--    Prior behaviour: auth.admins.totp_secret was replaced immediately, so an
--    abandoned change left the account bound to an unscanned secret (lockout).
-- 2. Creates auth.admin_handovers for a complete, auditable ownership transfer:
--    the outgoing admin proves possession of the current 6-digit code, the
--    incoming admin sets their own identity + password, scans a fresh QR code
--    and confirms it. The credential row is rotated in place, so the single
--    active super_admin invariant (035) is preserved and the outgoing admin's
--    sessions are revoked via token_version.

BEGIN;

-- ── 1. Pending TOTP secret staging ─────────────────────────────────
ALTER TABLE auth.admins
  ADD COLUMN IF NOT EXISTS pending_totp_secret     TEXT,
  ADD COLUMN IF NOT EXISTS pending_totp_expires_at TIMESTAMPTZ;

COMMENT ON COLUMN auth.admins.pending_totp_secret IS
  'Unconfirmed TOTP secret staged during setup/change. Promoted to totp_secret only after a valid code is presented.';
COMMENT ON COLUMN auth.admins.pending_totp_expires_at IS
  'Expiry for pending_totp_secret. Expired staged secrets are discarded and must be regenerated.';

-- ── 2. Ownership handover ledger ───────────────────────────────────
CREATE TABLE IF NOT EXISTS auth.admin_handovers (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    admin_id            UUID NOT NULL REFERENCES auth.admins(id) ON DELETE CASCADE,
    code_hash           TEXT NOT NULL UNIQUE,
    new_name            TEXT,
    new_email           TEXT,
    new_password_hash   TEXT,
    pending_totp_secret TEXT,
    status              TEXT NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'accepted', 'completed', 'cancelled', 'expired')),
    initiated_by_ip     TEXT,
    initiated_user_agent TEXT,
    initiated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at          TIMESTAMPTZ NOT NULL,
    accepted_at         TIMESTAMPTZ,
    completed_at        TIMESTAMPTZ,
    cancelled_at        TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS ix_admin_handovers_admin_status
    ON auth.admin_handovers (admin_id, status);

CREATE INDEX IF NOT EXISTS ix_admin_handovers_expiry
    ON auth.admin_handovers (expires_at)
    WHERE status IN ('pending', 'accepted');

COMMENT ON TABLE auth.admin_handovers IS
  'Single-use ownership transfer requests. code_hash is SHA-256 of the 64-char handover code shown once to the outgoing admin.';

COMMIT;

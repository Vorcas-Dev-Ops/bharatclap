-- 099_totp_secret_encryption.sql
-- Encrypts TOTP seeds at rest using the project's versioned AES-256-GCM
-- encryption (shared/src/utils/encryption.ts). The migration script
-- (scripts/migrateTotpEncryption.ts) populates the encrypted columns from
-- the existing plaintext values. Once verified, the legacy plaintext columns
-- can be dropped in a follow-up migration.
--
-- NOTE: The application layer handles both plaintext and encrypted values
-- during the transition period, so this migration is safe to run before
-- the application code is deployed.

BEGIN;

-- 1. Add encrypted columns alongside the existing plaintext columns.
ALTER TABLE auth.admins
  ADD COLUMN IF NOT EXISTS totp_secret_encrypted TEXT,
  ADD COLUMN IF NOT EXISTS pending_totp_secret_encrypted TEXT;

COMMENT ON COLUMN auth.admins.totp_secret_encrypted IS
  'AES-256-GCM encrypted TOTP base32 seed. Format: <version>:<iv>:<authTag>:<ciphertext>. Replaces totp_secret.';
COMMENT ON COLUMN auth.admins.pending_totp_secret_encrypted IS
  'AES-256-GCM encrypted pending TOTP seed staged during setup/change. Replaces pending_totp_secret.';

-- 2. Add encrypted column to the handover table.
ALTER TABLE auth.admin_handovers
  ADD COLUMN IF NOT EXISTS pending_totp_secret_encrypted TEXT;

COMMENT ON COLUMN auth.admin_handovers.pending_totp_secret_encrypted IS
  'AES-256-GCM encrypted pending TOTP seed for the incoming admin during handover.';

COMMIT;

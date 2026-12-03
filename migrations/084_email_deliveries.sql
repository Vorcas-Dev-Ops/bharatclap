-- BharatClap PostgreSQL Migration — transactional email delivery tracking
-- Owner: notification-service / notification
--
-- WHY THIS EXISTS
-- ---------------
-- Transactional email was previously fire-and-forget: a Nodemailer send was
-- either awaited inside a request handler (auth-service, provider-service) or
-- simply logged, and nothing recorded what happened afterwards. That makes it
-- impossible to answer the only questions that matter in production:
--   * was this email actually accepted by the provider (Resend), and when?
--   * which sends are stuck / failing right now?
--   * did we already send this exact notification, or is this a duplicate?
--   * did a recipient bounce or complain (domain reputation risk)?
--
-- This table makes every outbound email a first-class, durable row keyed by an
-- idempotency key, with the provider's message id retained as the handle for
-- Resend's own logs and any support ticket. It mirrors the philosophy of
-- migration 079 (OTP delivery): triggered / accepted / delivered are distinct,
-- and "accepted" is never presented as "delivered".
--
-- Status model:
--   queued    — job enqueued, provider not contacted yet
--   accepted  — provider accepted the send (message id recorded)
--   failed    — every attempt errored / provider rejected (see last_error)
--   skipped   — no provider configured, nothing left this process (local mock)
--   bounced   — provider webhook reported a hard/soft bounce
--   complained— provider webhook reported a spam complaint
--
-- Idempotency:
--   idempotency_key is UNIQUE. A producer that retries the same logical email
--   (same event id / business key) collides on insert and the existing row is
--   returned instead of sending twice. NULL is allowed (keyless sends) because
--   Postgres treats NULLs as distinct in a unique index.

BEGIN;

CREATE TABLE IF NOT EXISTS notification.email_deliveries (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key   TEXT,
  to_email          TEXT        NOT NULL,
  from_email        TEXT,
  subject           TEXT        NOT NULL,
  template_key      VARCHAR(64),
  status            VARCHAR(16) NOT NULL DEFAULT 'queued',
  provider          VARCHAR(32) NOT NULL DEFAULT 'resend',
  provider_message_id TEXT,
  provider_code     VARCHAR(32),
  last_error        TEXT,
  attempts          SMALLINT    NOT NULL DEFAULT 0,
  queued_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sent_at           TIMESTAMPTZ,
  delivered_at      TIMESTAMPTZ,
  failed_at         TIMESTAMPTZ,
  metadata          JSONB       NOT NULL DEFAULT '{}'::jsonb,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE notification.email_deliveries
    DROP CONSTRAINT IF EXISTS email_deliveries_status_check;
ALTER TABLE notification.email_deliveries
    ADD CONSTRAINT email_deliveries_status_check
    CHECK (status IN ('queued', 'accepted', 'failed', 'skipped', 'bounced', 'complained'));

-- One delivery per logical email. Empty string is treated as "no key" so a
-- caller passing '' does not collide with every other keyless send.
CREATE UNIQUE INDEX IF NOT EXISTS uq_email_deliveries_idempotency
    ON notification.email_deliveries (idempotency_key)
    WHERE idempotency_key IS NOT NULL AND idempotency_key <> '';

-- "What is failing or stuck right now?" — the read path under pressure.
CREATE INDEX IF NOT EXISTS ix_email_deliveries_not_accepted
    ON notification.email_deliveries (created_at DESC, status)
    WHERE status IN ('queued', 'failed');

-- Recipient history lookup (support: "what did we send this user?").
CREATE INDEX IF NOT EXISTS ix_email_deliveries_recipient
    ON notification.email_deliveries (to_email, created_at DESC);

COMMIT;

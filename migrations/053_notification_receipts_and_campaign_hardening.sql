-- 053_notification_receipts_and_campaign_hardening.sql
-- Fixes the notification / emergency-broadcast audit + read-model flaws:
--   1. Per-user read/dismiss state for fan-out (0-UUID "broadcast") notifications.
--      Previously is_read lived on the shared row, so a broadcast could never be
--      marked read by a user and could never be cleared from the unread badge.
--   2. Campaign hardening: actor identity, idempotency, expiry, honest delivery
--      accounting (delivery_summary) and a failure reason for the operator.
-- Owner: notification-service

-- ── 1. Per-user receipts for shared/broadcast notifications ────────────────
CREATE TABLE IF NOT EXISTS notification.receipts (
    notification_id UUID NOT NULL REFERENCES notification.notifications(id) ON DELETE CASCADE,
    user_id         UUID NOT NULL,
    role            VARCHAR(10) NOT NULL DEFAULT 'customer'
                    CHECK (role IN ('customer', 'provider')),
    is_read         BOOLEAN NOT NULL DEFAULT FALSE,
    read_at         TIMESTAMPTZ,
    dismissed_at    TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (notification_id, user_id)
);

CREATE INDEX IF NOT EXISTS ix_notification_receipts_user
    ON notification.receipts (user_id, role, is_read);

CREATE INDEX IF NOT EXISTS ix_notification_receipts_dismissed
    ON notification.receipts (user_id, dismissed_at)
    WHERE dismissed_at IS NOT NULL;

-- ── 2. Campaign hardening columns ──────────────────────────────────────────
ALTER TABLE notification.campaigns
    ADD COLUMN IF NOT EXISTS created_by_id    UUID,
    ADD COLUMN IF NOT EXISTS idempotency_key  TEXT,
    ADD COLUMN IF NOT EXISTS expires_at       TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS delivery_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS failure_reason   TEXT;

-- Sound/channel hints have been written by campaignRepository since 031 but no
-- migration ever created them, so every campaign insert failed with
-- 'column "sound_enabled" of relation "campaigns" does not exist'.
ALTER TABLE notification.campaigns
    ADD COLUMN IF NOT EXISTS sound_enabled BOOLEAN      NOT NULL DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS sound         VARCHAR(100) NOT NULL DEFAULT 'default';

-- One campaign per idempotency key: protects against double-submit / retries.
CREATE UNIQUE INDEX IF NOT EXISTS ux_notification_campaigns_idempotency
    ON notification.campaigns (idempotency_key)
    WHERE idempotency_key IS NOT NULL;

-- Emergency banners must expire instead of living for the 180-day retention window.
CREATE INDEX IF NOT EXISTS ix_notification_campaigns_expiry
    ON notification.campaigns (expires_at)
    WHERE expires_at IS NOT NULL;

-- Fast lookup of the campaign behind a fan-out notification row
-- (notification.notifications.metadata->>'campaign_id').
CREATE INDEX IF NOT EXISTS ix_notification_notifications_campaign_id
    ON notification.notifications ((metadata->>'campaign_id'));

-- ── 3. Delivery ledger semantics ───────────────────────────────────────────
-- Rows are inserted as 'queued' and only flipped to 'delivered' when a
-- transport (currently: in-app store) actually accepted them. This stops
-- delivered_count from being a copy of recipients_count.
COMMENT ON TABLE notification.notification_deliveries IS
    'Per-recipient delivery ledger. recipient_id is the auth.users id for both '
    'customers and providers so that /track-open can match opens. status: '
    'queued -> delivered|failed -> opened.';

-- ── 4. Backfill: existing broadcast rows start unread for everyone ─────────
-- No backfill of receipts is required: a missing receipt means "unread",
-- which is the correct default for a fan-out row.
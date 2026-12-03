-- 071_grace_windows.sql
-- BharatClap PostgreSQL Migration — just-booked grace windows (free cancel / free modify).
-- Owner: booking-service
--
-- Two server-authoritative grace windows anchored to booking.created_at:
--   * cancel within free_cancel_minutes of creation -> NO cancellation fee (full
--     refund); after -> a policy cancel_fee is deducted from the refund.
--   * add/modify a service within free_modify_minutes -> NO amendment fee; after
--     -> a policy modify_fee is folded into the SINGLE existing scope-change
--     payment obligation (never a second obligation row).
--
-- It changes NOTHING that rewrites history. It is the dedicated grace table the
-- plan requires (booking.refund_policies has no grace/fee columns and is not
-- extended). Mirrors the proven versioned reschedule_policies pattern (070) but
-- the repository FAILS CLOSED when no effective row exists (a missing policy is
-- never treated as free), unlike the reschedule env fallback.
--
-- Money is rupees NUMERIC(12,2), consistent with every other amendment/fee
-- column (delta_amount, booking_amendment_payments.amount, reschedule_fee). No
-- paise conversion happens here; the gateway boundary converts.
--
-- Idempotency conventions (project standard): explicit BEGIN/COMMIT applied
-- WITHOUT psql -1; CHECKs use DROP CONSTRAINT IF EXISTS + named ADD CONSTRAINT;
-- CREATE ... IF NOT EXISTS; seed guarded by WHERE NOT EXISTS.

BEGIN;

CREATE TABLE IF NOT EXISTS booking.grace_policies (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    free_cancel_minutes INT NOT NULL,
    cancel_fee          NUMERIC(12,2) NOT NULL,
    free_modify_minutes INT NOT NULL,
    modify_fee          NUMERIC(12,2) NOT NULL,
    policy_version      INT NOT NULL,
    effective_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Named CHECKs (DROP+ADD so the migration is re-runnable; existing rows cannot
-- violate them because durations and fees are non-negative by construction).
ALTER TABLE booking.grace_policies
    DROP CONSTRAINT IF EXISTS grace_policies_cancel_minutes_non_negative;
ALTER TABLE booking.grace_policies
    ADD CONSTRAINT grace_policies_cancel_minutes_non_negative
    CHECK (free_cancel_minutes >= 0);

ALTER TABLE booking.grace_policies
    DROP CONSTRAINT IF EXISTS grace_policies_cancel_fee_non_negative;
ALTER TABLE booking.grace_policies
    ADD CONSTRAINT grace_policies_cancel_fee_non_negative
    CHECK (cancel_fee >= 0);

ALTER TABLE booking.grace_policies
    DROP CONSTRAINT IF EXISTS grace_policies_modify_minutes_non_negative;
ALTER TABLE booking.grace_policies
    ADD CONSTRAINT grace_policies_modify_minutes_non_negative
    CHECK (free_modify_minutes >= 0);

ALTER TABLE booking.grace_policies
    DROP CONSTRAINT IF EXISTS grace_policies_modify_fee_non_negative;
ALTER TABLE booking.grace_policies
    ADD CONSTRAINT grace_policies_modify_fee_non_negative
    CHECK (modify_fee >= 0);

-- Exactly one row per version (history immutable; a bump INSERTs a new version).
CREATE UNIQUE INDEX IF NOT EXISTS uq_grace_policy_version
    ON booking.grace_policies (policy_version);

-- Selection index: the active policy is the latest effective row
-- (effective_at <= NOW() ORDER BY effective_at DESC, policy_version DESC LIMIT 1).
CREATE INDEX IF NOT EXISTS ix_grace_policy_effective
    ON booking.grace_policies (effective_at DESC, policy_version DESC);

-- Seed v1: free cancel 3 min (then Rs 99 fee), free modify 5 min (then Rs 49 fee).
-- The seed is the initial PRODUCTION policy only once amounts/periods are
-- approved; until sign-off it is a placeholder and the fee behaviour ships dark.
INSERT INTO booking.grace_policies
    (free_cancel_minutes, cancel_fee, free_modify_minutes, modify_fee, policy_version, effective_at)
SELECT 3, 99.00, 5, 49.00, 1, NOW()
WHERE NOT EXISTS (SELECT 1 FROM booking.grace_policies WHERE policy_version = 1);

COMMIT;

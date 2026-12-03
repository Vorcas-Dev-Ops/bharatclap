-- 070_reschedule_amendment.sql
-- BharatClap PostgreSQL Migration — Customer-initiated reschedule amendment.
-- Owner: booking-service
--
-- Adds a customer reschedule flow on the existing amendment state machine
-- (060 / 065 / 068) using the apply-then-collect pattern proven by approveExtend.
-- It changes NOTHING that rewrites history:
--   * booking_amendments gains the 'reschedule' kind (drop+re-add the named
--     CHECK so the migration is re-runnable; existing rows cannot violate it).
--   * one open reschedule per booking via a partial unique index (mirrors
--     uq_scope_change_pending_per_booking from 065).
--   * booking.booking_financial_snapshots gains a dedicated reschedule_fee
--     component. Nullable, NO default, so every historical row is byte-for-byte
--     unchanged and the 009 immutability trigger still holds. The fee is NEVER
--     merged into platform_fee.
--   * booking.reschedule_policies is a NEW versioned policy table (flat fee +
--     grace window). Rows are append-only by version; updatePolicy inserts a
--     NEW version rather than mutating history.
--
-- Idempotency conventions (project standard): explicit BEGIN/COMMIT applied
-- WITHOUT psql -1; CHECKs use DROP CONSTRAINT IF EXISTS + named ADD CONSTRAINT;
-- ADD COLUMN IF NOT EXISTS; CREATE ... IF NOT EXISTS.

BEGIN;

-- ── booking_amendments: 'reschedule' kind ────────────────────────────────
-- The kind constraint carries the Postgres auto-name booking_amendments_kind_check
-- (widened to include 'scope_change' in 065). Re-declare additively.
ALTER TABLE booking.booking_amendments
    DROP CONSTRAINT IF EXISTS booking_amendments_kind_check;
ALTER TABLE booking.booking_amendments
    ADD CONSTRAINT booking_amendments_kind_check
    CHECK (kind IN ('extend_time', 'additional_work', 'scope_change', 'reschedule'));

-- Only one open reschedule per booking at a time; approvals serialise.
CREATE UNIQUE INDEX IF NOT EXISTS uq_reschedule_pending_per_booking
    ON booking.booking_amendments (booking_id)
    WHERE kind = 'reschedule'
      AND status IN ('requested', 'quoted', 'customer_approved');

-- ── booking_financial_snapshots: dedicated reschedule-fee component ──────
-- Recorded in its OWN column so it is never silently folded into platform_fee
-- (requirement 6). NULL on every pre-existing row.
ALTER TABLE booking.booking_financial_snapshots
    ADD COLUMN IF NOT EXISTS reschedule_fee NUMERIC(12,2);

COMMENT ON COLUMN booking.booking_financial_snapshots.reschedule_fee IS
    'Customer reschedule fee applied in this snapshot version (own component; never merged into platform_fee)';

-- ── reschedule_policies (versioned, flat fee + grace window) ─────────────
-- Distinct from booking.refund_policies (which has no reschedule fields). Each
-- admin change inserts a NEW policy_version row; getActiveReschedulePolicy
-- returns the highest effective version. fee_amount is rupees NUMERIC(12,2),
-- consistent with every other amendment money column (delta_amount, amount).
CREATE TABLE IF NOT EXISTS booking.reschedule_policies (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    fee_amount         NUMERIC(12,2) NOT NULL DEFAULT 75.00,
    free_within_minutes INT NOT NULL DEFAULT 2,
    policy_version     INT NOT NULL,
    effective_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT reschedule_policies_fee_non_negative CHECK (fee_amount >= 0),
    CONSTRAINT reschedule_policies_grace_non_negative CHECK (free_within_minutes >= 0)
);

-- Exactly one row per version.
CREATE UNIQUE INDEX IF NOT EXISTS uq_reschedule_policy_version
    ON booking.reschedule_policies (policy_version);

CREATE INDEX IF NOT EXISTS ix_reschedule_policy_effective
    ON booking.reschedule_policies (effective_at DESC);

-- Seed v1 (fee Rs 75, free within 2 minutes of creation) the first time only.
INSERT INTO booking.reschedule_policies (fee_amount, free_within_minutes, policy_version, effective_at)
SELECT 75.00, 2, 1, NOW()
WHERE NOT EXISTS (SELECT 1 FROM booking.reschedule_policies WHERE policy_version = 1);

COMMIT;

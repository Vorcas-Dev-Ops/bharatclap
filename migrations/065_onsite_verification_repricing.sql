-- 065_onsite_verification_repricing.sql
-- BharatClap PostgreSQL Migration — On-site verification + dynamic repricing groundwork
-- Owner: booking-service
--
-- Phase 1 of the on-site verification & dynamic price adjustment workflow:
--   * booking_amendments gains the 'scope_change' kind (swap/add/remove repricing)
--   * amendment delta payments move off COD onto online rails ('online' method
--     value + amount > 0), defaults flip from 'cod' to 'online'
--   * recurring plans default to 'online' (COD plans pause instead of renewing)
--   * booking_amendment_refunds records gateway refunds for negative deltas
--     (a refund is NEVER a negative payment row)
--   * booking_face_verifications is the append-only audit record behind the
--     start-of-service face check (image_hash only, biometric data not stored)
--   * bookings gain start-verification bookkeeping columns
--
-- Idempotency conventions (project standard): explicit BEGIN/COMMIT so this
-- file is applied WITHOUT psql -1; constraints use DROP CONSTRAINT IF EXISTS +
-- ADD CONSTRAINT with explicit names (ADD CONSTRAINT has no IF NOT EXISTS form);
-- FKs go through guarded DO blocks (008/061 style); ADD COLUMN IF NOT EXISTS.
-- CHECKs are additive and validated against the live dev DB first: zero
-- amendment rows, zero amendment payment rows and zero recurring plan rows
-- exist, so no existing row can violate any constraint added here. Historical
-- COD bookings keep payment_method='cod' deliberately (read-only legacy).

BEGIN;

-- ── booking_amendments: 'scope_change' kind + one-pending guard ──────────
-- The kind constraint was declared inline in 060 and carries the Postgres
-- auto-name booking_amendments_kind_check (verified against the live DB).
ALTER TABLE booking.booking_amendments
    DROP CONSTRAINT IF EXISTS booking_amendments_kind_check;
ALTER TABLE booking.booking_amendments
    ADD CONSTRAINT booking_amendments_kind_check
    CHECK (kind IN ('extend_time', 'additional_work', 'scope_change'));

-- A scope_change carries its own after-scope snapshot; minutes/subservice
-- guards stay exactly as before for the legacy kinds.
ALTER TABLE booking.booking_amendments
    DROP CONSTRAINT IF EXISTS amendments_scope_change_has_after;
ALTER TABLE booking.booking_amendments
    ADD CONSTRAINT amendments_scope_change_has_after
    CHECK (kind <> 'scope_change' OR proposed_snapshot IS NOT NULL);

-- Only one pending scope change per booking at a time; applications serialize.
CREATE UNIQUE INDEX IF NOT EXISTS uq_scope_change_pending_per_booking
    ON booking.booking_amendments (booking_id)
    WHERE kind = 'scope_change'
      AND status IN ('requested', 'quoted', 'customer_approved');

-- ── booking_amendment_payments: online rails only ────────────────────────
-- 'cod' remains a legal stored value so rows created before the COD block stay
-- readable; the service no longer creates one. 'online' is the new rail for
-- collected increases (payment link or QR) replacing the per-booking-method
-- cod/upi split.
ALTER TABLE booking.booking_amendment_payments
    DROP CONSTRAINT IF EXISTS booking_amendment_payments_method_check;
ALTER TABLE booking.booking_amendment_payments
    ADD CONSTRAINT booking_amendment_payments_method_check
    CHECK (method IN ('cod', 'upi', 'prepaid', 'online'));

ALTER TABLE booking.booking_amendment_payments
    ALTER COLUMN method SET DEFAULT 'online';

ALTER TABLE booking.booking_amendment_payments
    DROP CONSTRAINT IF EXISTS amendment_payments_amount_positive;
ALTER TABLE booking.booking_amendment_payments
    ADD CONSTRAINT amendment_payments_amount_positive
    CHECK (amount > 0);

-- ── recurring_plans: online default (COD plans pause, never renew) ───────
ALTER TABLE booking.recurring_plans
    ALTER COLUMN payment_method SET DEFAULT 'online';

-- ── booking_amendment_refunds (negative-delta refunds) ───────────────────
-- Mirror of booking_amendment_payments for decreases: one refund per
-- amendment, idempotent on the gateway refund id, append-safe via status
-- transitions. Distinct from cancellation refunds (refund.refunds); this
-- table only ever nets against a COLLECTED delta of the same amendment.
CREATE TABLE IF NOT EXISTS booking.booking_amendment_refunds (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    amendment_id            UUID NOT NULL REFERENCES booking.booking_amendments(id) ON DELETE CASCADE,
    booking_id              UUID NOT NULL,
    amount                  NUMERIC(12,2) NOT NULL,
    gateway_refund_id       TEXT,
    status                  VARCHAR(16) NOT NULL DEFAULT 'pending'
                            CHECK (status IN ('pending', 'processed', 'failed')),
    reason                  TEXT,
    idempotency_key         TEXT,
    processed_at            TIMESTAMPTZ,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT amendment_refunds_amount_positive CHECK (amount > 0)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_amendment_refund_amendment
    ON booking.booking_amendment_refunds (amendment_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_amendment_refund_idempotency
    ON booking.booking_amendment_refunds (idempotency_key)
    WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS ix_amendment_refund_booking
    ON booking.booking_amendment_refunds (booking_id);

-- ── booking_face_verifications (append-only start-check audit) ───────────
-- Stores only the SHA-256 image hash plus method/result metadata: no
-- biometric template and no raw image ever land here (D5). Freshness and
-- booking+provider binding are enforced service-side; a reassignment
-- invalidates prior passes for the new provider.
CREATE TABLE IF NOT EXISTS booking.booking_face_verifications (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    booking_id              UUID NOT NULL,
    provider_id             UUID NOT NULL,
    status                  VARCHAR(16) NOT NULL
                            CHECK (status IN ('passed', 'failed', 'manual_override')),
    method                  VARCHAR(32) NOT NULL,       -- mock | vendor | manual
    image_hash              TEXT,                       -- sha256 of capture, never the image
    liveness_passed         BOOLEAN NOT NULL DEFAULT false,
    capture_age_seconds     INT,
    actor_id                UUID,
    override_reason         TEXT,
    detail                  JSONB,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ix_face_verif_booking
    ON booking.booking_face_verifications (booking_id, created_at);

CREATE INDEX IF NOT EXISTS ix_face_verif_provider
    ON booking.booking_face_verifications (provider_id, created_at);

-- ── bookings: start-verification bookkeeping ─────────────────────────────
ALTER TABLE booking.bookings ADD COLUMN IF NOT EXISTS start_verified_at TIMESTAMPTZ;
ALTER TABLE booking.bookings ADD COLUMN IF NOT EXISTS start_face_passed_at TIMESTAMPTZ;
ALTER TABLE booking.bookings ADD COLUMN IF NOT EXISTS face_verification_id UUID;

-- ── cross-schema FKs (008/061 guarded style) ─────────────────────────────
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_amendment_refund_booking') THEN
        ALTER TABLE booking.booking_amendment_refunds
            ADD CONSTRAINT fk_amendment_refund_booking
            FOREIGN KEY (booking_id) REFERENCES booking.bookings(id) ON DELETE CASCADE;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_face_verif_booking') THEN
        ALTER TABLE booking.booking_face_verifications
            ADD CONSTRAINT fk_face_verif_booking
            FOREIGN KEY (booking_id) REFERENCES booking.bookings(id) ON DELETE CASCADE;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_face_verif_provider') THEN
        ALTER TABLE booking.booking_face_verifications
            ADD CONSTRAINT fk_face_verif_provider
            FOREIGN KEY (provider_id) REFERENCES provider.providers(id) ON DELETE RESTRICT;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_booking_face_verification') THEN
        ALTER TABLE booking.bookings
            ADD CONSTRAINT fk_booking_face_verification
            FOREIGN KEY (face_verification_id) REFERENCES booking.booking_face_verifications(id) ON DELETE SET NULL;
    END IF;
END $$;

-- ── triggers (helper re-declaration 061-style) ───────────────────────────
CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION prevent_modification()
RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'IMMUTABLE RECORD: % rows cannot be modified or deleted. table=%',
        TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME, TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_updated_amendment_refunds ON booking.booking_amendment_refunds;
CREATE TRIGGER trg_updated_amendment_refunds BEFORE UPDATE ON booking.booking_amendment_refunds
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Face verification history is insert-only by contract.
DROP TRIGGER IF EXISTS trg_immutable_booking_face_verifications ON booking.booking_face_verifications;
CREATE TRIGGER trg_immutable_booking_face_verifications
    BEFORE UPDATE OR DELETE ON booking.booking_face_verifications
    FOR EACH ROW EXECUTE FUNCTION prevent_modification();

COMMIT;

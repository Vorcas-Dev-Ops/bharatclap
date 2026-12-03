-- 066_admin_verification_override.sql
-- BharatClap PostgreSQL Migration — administrative verification-override record
-- Owner: booking-service
--
-- Phase 2.1 security closure. FORCE_START / OVERRIDE_OTP used to fake the
-- customer-side verification by writing start_otp_verified / end_otp_verified
-- = true directly on the booking row. That falsified an authn fact the start
-- gate treats as ground truth, so it is removed. An administrative override is
-- now a first-class, SEPARATE record: this append-only table says "an admin,
-- acting under bookings:face_override and for a mandatory reason, moved this
-- booking past a verification step that no OTP/face evidence produced."
--
-- The booking row keeps only operational truths (status, started_at /
-- completed_at, settlement), never the verified flags, when the change came
-- from an override. The override row plus a booking_activities entry are the
-- audit trail; the immutability trigger (same prevent_modification() helper as
-- 065) means the record cannot be edited or deleted after the fact.
--
-- Idempotency conventions (project standard): explicit BEGIN/COMMIT so this
-- file is applied WITHOUT psql -1; CREATE TABLE IF NOT EXISTS; constraints use
-- explicit names; FKs go through guarded DO blocks (008/061/065 style);
-- triggers use DROP TRIGGER IF EXISTS + CREATE TRIGGER.

BEGIN;

CREATE TABLE IF NOT EXISTS booking.booking_admin_overrides (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    booking_id       UUID NOT NULL,
    action           VARCHAR(32) NOT NULL
                     CHECK (action IN ('force_start', 'override_start_otp', 'override_end_otp')),
    -- Actor is stored as text: admin principal ids are UUIDs in practice, but a
    -- tamper-evident audit row must never fail to write because an unexpected
    -- principal shape (legacy mongo id, 'system') cannot be cast to uuid.
    admin_user_id    TEXT,
    admin_role       VARCHAR(32),
    reason           TEXT NOT NULL,
    previous_status  VARCHAR(32),
    resulting_status VARCHAR(32),
    detail           JSONB,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ix_admin_overrides_booking
    ON booking.booking_admin_overrides (booking_id, created_at);

-- ── cross-schema / intra-schema FK (guarded DO block, 065 style) ─────────
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_admin_override_booking') THEN
        ALTER TABLE booking.booking_admin_overrides
            ADD CONSTRAINT fk_admin_override_booking
            FOREIGN KEY (booking_id) REFERENCES booking.bookings(id) ON DELETE CASCADE;
    END IF;
END $$;

-- ── triggers (helper re-declaration, 065-style) ──────────────────────────
CREATE OR REPLACE FUNCTION prevent_modification()
RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'IMMUTABLE RECORD: % rows cannot be modified or deleted. table=%',
        TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME, TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

-- Administrative override history is insert-only by contract.
DROP TRIGGER IF EXISTS trg_immutable_booking_admin_overrides ON booking.booking_admin_overrides;
CREATE TRIGGER trg_immutable_booking_admin_overrides
    BEFORE UPDATE OR DELETE ON booking.booking_admin_overrides
    FOR EACH ROW EXECUTE FUNCTION prevent_modification();

COMMIT;

-- 067_face_verification_privacy.sql
-- BharatClap PostgreSQL Migration — Phase 3 (PART B replay idempotency + PART C privacy/retention)
-- Owner: booking-service
--
-- Additive, idempotent. Extends the append-only booking.booking_face_verifications
-- audit (migration 065) with:
--   * capture_ref / match_score / consent_at / retention_expires_at (PART C):
--     the raw biometric NEVER lands here — capture_ref is an opaque private
--     storage pointer and image_hash (065) is its SHA-256. consent_at records
--     the data-principal's consent instant; retention_expires_at is the
--     scheduled purge date for the referenced capture.
--   * idempotency_key (PART B replay protection): one logical submission lands
--     exactly one evidence row; a retried request replays the original.
--
-- Because the table is insert-only (trg_immutable_booking_face_verifications),
-- a retention PURGE cannot UPDATE these rows. Instead a separate append-only
-- event table booking.face_verification_purges records when the underlying
-- biometric object was destroyed; the audit history is never deleted.
--
-- Idempotency conventions (project standard): BEGIN/COMMIT, ADD COLUMN IF NOT
-- EXISTS, CREATE ... IF NOT EXISTS, guarded DO blocks for FKs.

BEGIN;

-- ── booking_face_verifications: privacy + idempotency columns ────────────
ALTER TABLE booking.booking_face_verifications ADD COLUMN IF NOT EXISTS capture_ref        TEXT;
ALTER TABLE booking.booking_face_verifications ADD COLUMN IF NOT EXISTS match_score        NUMERIC(5,4);
ALTER TABLE booking.booking_face_verifications ADD COLUMN IF NOT EXISTS consent_at         TIMESTAMPTZ;
ALTER TABLE booking.booking_face_verifications ADD COLUMN IF NOT EXISTS retention_expires_at TIMESTAMPTZ;
ALTER TABLE booking.booking_face_verifications ADD COLUMN IF NOT EXISTS idempotency_key    TEXT;

-- Replay protection: at most one evidence row per submission key. Partial so
-- legacy/manual rows (idempotency_key IS NULL) are unaffected.
CREATE UNIQUE INDEX IF NOT EXISTS uq_face_verif_idempotency
    ON booking.booking_face_verifications (idempotency_key)
    WHERE idempotency_key IS NOT NULL;

-- Purge sweeps by scheduled expiry.
CREATE INDEX IF NOT EXISTS ix_face_verif_retention
    ON booking.booking_face_verifications (retention_expires_at)
    WHERE retention_expires_at IS NOT NULL;

-- ── face_verification_purges (append-only destruction-of-capture events) ──
CREATE TABLE IF NOT EXISTS booking.face_verification_purges (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    face_verification_id    UUID NOT NULL,
    booking_id              UUID NOT NULL,
    purged_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    reason                  TEXT NOT NULL,
    actor_id                UUID,
    detail                  JSONB
);

CREATE INDEX IF NOT EXISTS ix_face_purges_verification
    ON booking.face_verification_purges (face_verification_id);

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_face_purge_verification') THEN
        ALTER TABLE booking.face_verification_purges
            ADD CONSTRAINT fk_face_purge_verification
            FOREIGN KEY (face_verification_id) REFERENCES booking.booking_face_verifications(id) ON DELETE RESTRICT;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_face_purge_booking') THEN
        ALTER TABLE booking.face_verification_purges
            ADD CONSTRAINT fk_face_purge_booking
            FOREIGN KEY (booking_id) REFERENCES booking.bookings(id) ON DELETE CASCADE;
    END IF;
END $$;

-- Purge events are also insert-only: destruction history cannot be edited.
DROP TRIGGER IF EXISTS trg_immutable_face_verification_purges ON booking.face_verification_purges;
CREATE TRIGGER trg_immutable_face_verification_purges
    BEFORE UPDATE OR DELETE ON booking.face_verification_purges
    FOR EACH ROW EXECUTE FUNCTION prevent_modification();

COMMIT;

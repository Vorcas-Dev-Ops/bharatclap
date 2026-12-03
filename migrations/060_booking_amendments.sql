-- 060_booking_amendments.sql
-- BharatClap PostgreSQL Migration — Extend / Additional-Work amendments
-- Owner: booking-service
--
-- Two live-booking behaviours are modelled differently but share one
-- amendment state machine:
--   * Extend a Job       -> amends the SAME booking (kind 'extend_time').
--   * Additional Work    -> spawns a LINKED CHILD booking (kind 'additional_work'),
--                           the parent is never mutated.
--
-- Every price change flows request -> provider quote -> customer-approve ->
-- server-apply. The mutable booking_amendments row carries the state machine
-- (optimistic-locked via version); booking_amendment_events is append-only
-- audit history (immutability trigger attached in 061).
--
-- booking_payment_collections is 1:1 with booking (booking_id UNIQUE), so a
-- price delta CANNOT be a second row on it. booking_amendment_payments is an
-- independent, idempotent delta-collection table (one per amendment) so the
-- original collection row is never mutated.

BEGIN;

-- ── bookings: parent/child + amendment bookkeeping ─────────────────
ALTER TABLE booking.bookings ADD COLUMN IF NOT EXISTS parent_booking_id UUID REFERENCES booking.bookings(id);
ALTER TABLE booking.bookings ADD COLUMN IF NOT EXISTS booking_kind VARCHAR(12) NOT NULL DEFAULT 'standard';
ALTER TABLE booking.bookings ADD COLUMN IF NOT EXISTS amended_at TIMESTAMPTZ;

-- booking_kind is a two-value enum. Re-declared additively (drop+add of the
-- check only; no existing rows can violate it because of the DEFAULT).
ALTER TABLE booking.bookings DROP CONSTRAINT IF EXISTS bookings_booking_kind_check;
ALTER TABLE booking.bookings ADD CONSTRAINT bookings_booking_kind_check
    CHECK (booking_kind IN ('standard', 'additional_work'));

CREATE INDEX IF NOT EXISTS ix_bookings_parent
    ON booking.bookings (parent_booking_id)
    WHERE parent_booking_id IS NOT NULL;

-- ── booking_amendments (mutable state machine) ─────────────────────
CREATE TABLE IF NOT EXISTS booking.booking_amendments (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    booking_id              UUID NOT NULL REFERENCES booking.bookings(id) ON DELETE CASCADE,
    kind                    VARCHAR(20) NOT NULL
                            CHECK (kind IN ('extend_time', 'additional_work')),
    status                  VARCHAR(16) NOT NULL DEFAULT 'requested'
                            CHECK (status IN (
                                'requested', 'quoted', 'customer_approved',
                                'customer_declined', 'provider_rejected',
                                'expired', 'applied'
                            )),
    requested_by            VARCHAR(12),
    -- extend_time: the extra minutes to append to the current visit.
    extra_minutes           INT,
    -- additional_work: child service snapshot inputs.
    subservice_id           UUID,
    quantity                INT,
    -- Server-computed price delta (extend) or child total (additional_work).
    delta_amount            NUMERIC(12,2),
    previous_snapshot       JSONB,
    proposed_snapshot       JSONB,   -- for additional_work this is the FULL child snapshot
    requested_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    quoted_at               TIMESTAMPTZ,
    expires_at              TIMESTAMPTZ,
    customer_approved_at    TIMESTAMPTZ,
    applied_at              TIMESTAMPTZ,
    child_booking_id        UUID,    -- set when additional_work approval creates the child
    version                 INT NOT NULL DEFAULT 0,
    idempotency_key         TEXT,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT amendments_extra_minutes_positive
        CHECK (extra_minutes IS NULL OR extra_minutes > 0),
    CONSTRAINT amendments_quantity_positive
        CHECK (quantity IS NULL OR quantity >= 1),
    CONSTRAINT amendments_extend_has_minutes
        CHECK (kind <> 'extend_time' OR extra_minutes IS NOT NULL),
    CONSTRAINT amendments_addwork_has_subservice
        CHECK (kind <> 'additional_work' OR subservice_id IS NOT NULL)
);

-- Exactly one child per additional-work amendment; also blocks a duplicate
-- approve from creating a second child.
CREATE UNIQUE INDEX IF NOT EXISTS uq_amendment_idempotency
    ON booking.booking_amendments (idempotency_key)
    WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS ix_amend_booking
    ON booking.booking_amendments (booking_id, status);

-- ── booking_amendment_events (append-only audit history) ───────────
CREATE TABLE IF NOT EXISTS booking.booking_amendment_events (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    amendment_id            UUID NOT NULL REFERENCES booking.booking_amendments(id) ON DELETE CASCADE,
    event                   VARCHAR(16) NOT NULL,
    actor                   VARCHAR(12),
    actor_id                UUID,
    detail                  JSONB,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ix_amend_events_amendment
    ON booking.booking_amendment_events (amendment_id, created_at);

-- ── booking_amendment_payments (independent idempotent delta) ──────
CREATE TABLE IF NOT EXISTS booking.booking_amendment_payments (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    amendment_id            UUID NOT NULL REFERENCES booking.booking_amendments(id) ON DELETE CASCADE,
    booking_id              UUID NOT NULL,
    amount                  NUMERIC(12,2) NOT NULL,
    method                  VARCHAR(20) NOT NULL DEFAULT 'cod'
                            CHECK (method IN ('cod', 'upi', 'prepaid')),
    status                  VARCHAR(16) NOT NULL DEFAULT 'pending'
                            CHECK (status IN ('pending', 'link_created', 'collected', 'waived', 'failed')),
    payment_order_ref       TEXT,
    transaction_id          TEXT,
    webhook_idempotency_key TEXT,
    collected_at            TIMESTAMPTZ,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One adjustment per amendment.
CREATE UNIQUE INDEX IF NOT EXISTS uq_amendment_payment_amendment
    ON booking.booking_amendment_payments (amendment_id);

-- Never collect the delta twice on a replayed webhook.
CREATE UNIQUE INDEX IF NOT EXISTS uq_amendment_payment_webhook
    ON booking.booking_amendment_payments (webhook_idempotency_key)
    WHERE webhook_idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS ix_amendment_payment_booking
    ON booking.booking_amendment_payments (booking_id);

COMMIT;

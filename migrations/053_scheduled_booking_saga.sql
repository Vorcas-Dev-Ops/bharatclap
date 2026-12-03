-- 053_scheduled_booking_saga.sql
-- BharatClap PostgreSQL Migration — scheduled booking saga
-- Owner: booking-service
--
-- The booking flow needs a Calendar-Service style slot reservation that a
-- booking can *hold* for a bounded time while payment / confirmation is in
-- flight, then either finalise into a booked slot or release on failure.
--
-- booking.slot_capacities only tracks counters (booked_count / max_capacity)
-- and cannot express "this provider's 10:00 slot is reserved until 10:14".
-- booking.slot_holds adds that reservation with an explicit expiry, an
-- atomic acquire (unique partial index) and terminal RELEASED / EXPIRED states.

BEGIN;

-- ── slot_holds ─────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS booking.slot_holds (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    booking_id              UUID NOT NULL REFERENCES booking.bookings(id) ON DELETE CASCADE,
    provider_id             UUID NOT NULL,               -- auth.users.id of the partner
    slot_date               DATE NOT NULL,
    slot                    VARCHAR(20) NOT NULL,        -- IST start time, "HH:MM"
    status                  VARCHAR(12) NOT NULL DEFAULT 'HELD'
                            CHECK (status IN ('HELD', 'BOOKED', 'RELEASED', 'EXPIRED')),
    expires_at              TIMESTAMPTZ NOT NULL,
    held_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    finalized_at            TIMESTAMPTZ,
    released_at             TIMESTAMPTZ,
    release_reason          TEXT,
    legacy_mongo_id         TEXT,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- A booking may only ever own one live reservation. The unique index is what
-- makes "acquire" atomic: a second concurrent acquire raises 23505 instead of
-- silently creating a duplicate hold.
CREATE UNIQUE INDEX IF NOT EXISTS uq_slot_hold_booking_live
    ON booking.slot_holds (booking_id)
    WHERE status IN ('HELD', 'BOOKED');

-- A partner can only hold one live reservation in a given slot. This is the
-- double-booking guard the dispatch loop relies on: the loser of the race
-- gets a conflict and is asked to try another partner / slot.
CREATE UNIQUE INDEX IF NOT EXISTS uq_slot_hold_provider_slot_live
    ON booking.slot_holds (provider_id, slot_date, slot)
    WHERE status = 'HELD';

-- Sweeper index: only live holds can expire.
CREATE INDEX IF NOT EXISTS ix_slot_hold_expiry
    ON booking.slot_holds (expires_at)
    WHERE status = 'HELD';

-- Admin list / provider calendar lookups.
CREATE INDEX IF NOT EXISTS ix_slot_hold_provider_date
    ON booking.slot_holds (provider_id, slot_date);

CREATE INDEX IF NOT EXISTS ix_slot_hold_status
    ON booking.slot_holds (status, expires_at);

-- ── bookings.status: represent the saga's failure outcomes ──────────
-- payment_failed  — the payment window closed before the slot hold could be
--                   finalised (online payment abandoned / provider declined).
-- no_availability — no partner could supply the requested slot at all.
ALTER TABLE booking.bookings DROP CONSTRAINT IF EXISTS bookings_status_check;

ALTER TABLE booking.bookings ADD CONSTRAINT bookings_status_check
    CHECK (status IN (
        'pending', 'scheduled', 'provider_searching',
        'unassigned_timeout', 'HIGH_DEMAND_TIMEOUT',
        'assigned', 'provider_accepted', 'accepted',
        'confirmed', 'ready_confirmed',
        'cancellation_requested', 'delayed', 'expired',
        'rejected', 'on_the_way', 'arrived', 'reached',
        'otp_verified', 'in_progress', 'completed',
        'cancelled', 'refund_processing',
        'waiting_start_otp', 'waiting_end_otp',
        'reassigned', 'service_completed',
        'payment_pending',
        'payment_failed', 'no_availability'
    ));

COMMIT;

-- 061_recurring_amendment_triggers_constraints.sql
-- BharatClap PostgreSQL Migration — Recurring/amendment triggers + cross-schema FKs
-- Owner: booking-service
--
-- Adds the automatic updated_at triggers, the append-only immutability trigger
-- on booking_amendment_events, and the cross-schema foreign keys for the new
-- tables. FKs are added via guarded DO blocks so the file stays idempotent
-- (a plain ALTER TABLE ADD CONSTRAINT would abort on re-apply).
--
-- No new DB grants: the app connects as an owner role that already has
-- read/write on the booking schema, and admin access reuses the existing
-- 'bookings' permission resource (no change to the roles/permissions matrix).

BEGIN;

-- ── helper functions (idempotent re-declaration) ───────────────────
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

-- ── updated_at triggers (010 style) ────────────────────────────────
DROP TRIGGER IF EXISTS trg_updated_recurring_plans ON booking.recurring_plans;
CREATE TRIGGER trg_updated_recurring_plans BEFORE UPDATE ON booking.recurring_plans
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

DROP TRIGGER IF EXISTS trg_updated_recurring_runs ON booking.recurring_runs;
CREATE TRIGGER trg_updated_recurring_runs BEFORE UPDATE ON booking.recurring_runs
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

DROP TRIGGER IF EXISTS trg_updated_booking_amendments ON booking.booking_amendments;
CREATE TRIGGER trg_updated_booking_amendments BEFORE UPDATE ON booking.booking_amendments
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

DROP TRIGGER IF EXISTS trg_updated_amendment_payments ON booking.booking_amendment_payments;
CREATE TRIGGER trg_updated_amendment_payments BEFORE UPDATE ON booking.booking_amendment_payments
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ── immutability trigger on the append-only event history ──────────
-- Safe here because booking_amendment_events is insert-only by contract.
DROP TRIGGER IF EXISTS trg_immutable_booking_amendment_events ON booking.booking_amendment_events;
CREATE TRIGGER trg_immutable_booking_amendment_events
    BEFORE UPDATE OR DELETE ON booking.booking_amendment_events
    FOR EACH ROW EXECUTE FUNCTION prevent_modification();

-- ── cross-schema foreign keys (consistent with 008) ────────────────
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_recurring_plan_user') THEN
        ALTER TABLE booking.recurring_plans
            ADD CONSTRAINT fk_recurring_plan_user
            FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE RESTRICT;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_recurring_plan_subservice') THEN
        ALTER TABLE booking.recurring_plans
            ADD CONSTRAINT fk_recurring_plan_subservice
            FOREIGN KEY (subservice_id) REFERENCES catalog.subservices(id) ON DELETE RESTRICT;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_recurring_plan_address') THEN
        ALTER TABLE booking.recurring_plans
            ADD CONSTRAINT fk_recurring_plan_address
            FOREIGN KEY (address_id) REFERENCES auth.addresses(id) ON DELETE RESTRICT;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_booking_recurring_plan') THEN
        ALTER TABLE booking.bookings
            ADD CONSTRAINT fk_booking_recurring_plan
            FOREIGN KEY (recurring_plan_id) REFERENCES booking.recurring_plans(id) ON DELETE SET NULL;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_amendment_subservice') THEN
        ALTER TABLE booking.booking_amendments
            ADD CONSTRAINT fk_amendment_subservice
            FOREIGN KEY (subservice_id) REFERENCES catalog.subservices(id) ON DELETE RESTRICT;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_amendment_child_booking') THEN
        ALTER TABLE booking.booking_amendments
            ADD CONSTRAINT fk_amendment_child_booking
            FOREIGN KEY (child_booking_id) REFERENCES booking.bookings(id) ON DELETE SET NULL;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_amendment_payment_booking') THEN
        ALTER TABLE booking.booking_amendment_payments
            ADD CONSTRAINT fk_amendment_payment_booking
            FOREIGN KEY (booking_id) REFERENCES booking.bookings(id) ON DELETE CASCADE;
    END IF;
END $$;

COMMIT;

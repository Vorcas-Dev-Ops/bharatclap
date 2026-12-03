-- 050_admin_assignment_history.sql
-- BharatClap Migration — Admin direct assignment audit history + partner release requests
--
-- Purpose:
--   1. booking.assignment_history — a complete, append-only record of every
--      provider→booking transition regardless of source (admin direct assign,
--      auto-dispatch accept, partner-accept) so ops can see who assigned what,
--      when, from whom, why, and whether an eligibility override was used.
--   2. booking.release_requests — the partner-initiated "release me from this
--      job" task that lands in the admin queue. On approval booking-service
--      unassigns the partner, cancels the masking session hook, and notifies
--      the customer.
--
-- Schema note: provider.providers and auth.users live in sibling schemas that
-- 008 wires up as a dedicated cross-schema-FK step. To keep this migration
-- ordering-independent and avoid hard FK coupling to foreign schemas, those
-- columns are plain UUIDs (matching how other booking-owned tables reference
-- provider ids). booking_id is same-schema (owner: booking-service) so it gets
-- a real FK.

-- ── 1. Assignment history ──────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS booking.assignment_history (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  booking_id         UUID NOT NULL REFERENCES booking.bookings(id) ON DELETE CASCADE,
  from_provider_id   UUID,                              -- provider.providers.id (NULL on first assign)
  to_provider_id     UUID NOT NULL,                     -- provider.providers.id
  assigned_by        UUID,                              -- auth.users.id of the admin; NULL for system sources
  source             TEXT NOT NULL
                     CHECK (source IN ('admin', 'auto_dispatch', 'partner_accept')),
  override_used      BOOLEAN NOT NULL DEFAULT FALSE,
  reason             TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- Admin assignments must record the acting admin; system sources do not have one.
  CONSTRAINT chk_assignment_actor CHECK (
    (source = 'admin' AND assigned_by IS NOT NULL)
    OR (source <> 'admin')
  )
);

CREATE INDEX IF NOT EXISTS ix_assignment_booking
  ON booking.assignment_history (booking_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_assignment_provider
  ON booking.assignment_history (to_provider_id, created_at DESC);

-- ── 2. Partner-initiated release requests ──────────────────────────────────
CREATE TABLE IF NOT EXISTS booking.release_requests (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  booking_id        UUID NOT NULL REFERENCES booking.bookings(id) ON DELETE CASCADE,
  provider_id       UUID NOT NULL,                     -- provider.providers.id of the assigned partner
  requested_by      UUID NOT NULL,                     -- auth.users.id of the partner
  reason            TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'approved', 'rejected')),
  handled_by        UUID,                              -- auth.users.id of the admin who resolved it
  resolution_note   TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- At most one open release request per booking at a time.
CREATE UNIQUE INDEX IF NOT EXISTS uq_release_request_open
  ON booking.release_requests (booking_id)
  WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS ix_release_request_status
  ON booking.release_requests (status, created_at DESC);

CREATE TRIGGER trg_release_requests_updated_at
  BEFORE UPDATE ON booking.release_requests
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ── 3. Role grants (mirrors the per-schema model of 012 / 045) ─────────────
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'bharatclap_migrator') THEN
    EXECUTE 'GRANT USAGE ON SCHEMA booking TO bharatclap_migrator';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA booking TO bharatclap_migrator';
  END IF;

  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'bharatclap_booking') THEN
    EXECUTE 'GRANT USAGE ON SCHEMA booking TO bharatclap_booking';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA booking TO bharatclap_booking';
    EXECUTE 'ALTER DEFAULT PRIVILEGES IN SCHEMA booking GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO bharatclap_booking';
  END IF;
END $$;

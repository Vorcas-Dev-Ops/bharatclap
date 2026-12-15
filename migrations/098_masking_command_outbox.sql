-- 098_masking_command_outbox.sql
-- Transactional outbox for masking lifecycle commands.
--
-- Booking-service writes a masking command row inside the SAME transaction as
-- the booking state change (provider assigned, cancelled, etc.). A separate
-- poller (maskingCommandOutboxPoller) claims pending rows with SKIP LOCKED,
-- POSTs them to masking-service, and marks them DELIVERED on success.
--
-- This decouples the masking session lifecycle from the booking transaction
-- while guaranteeing at-least-once delivery. The masking service validates
-- the booking version on receipt to guard against stale or duplicate commands.

CREATE TABLE IF NOT EXISTS booking.masking_command_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  command_id text NOT NULL UNIQUE,          -- idempotency key (e.g. "mask_open_<booking_uuid>")
  booking_id uuid NOT NULL,
  booking_version integer NOT NULL,         -- optimistic concurrency: masking validates against its session
  command_type text NOT NULL
    CHECK (command_type IN ('open_session','cancel_session')),
  payload jsonb NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING','PROCESSING','DELIVERED','FAILED','DLQ')),
  attempts integer NOT NULL DEFAULT 0,
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  last_attempted_at timestamptz,
  lease_expires_at timestamptz
);

-- Fast lookup for the poller (claim by status) and for idempotency inserts
CREATE INDEX IF NOT EXISTS ix_masking_cmd_status
  ON booking.masking_command_outbox (status, created_at);

CREATE INDEX IF NOT EXISTS ix_masking_cmd_booking
  ON booking.masking_command_outbox (booking_id);

-- Updated-at trigger (mirrors the per-table pattern of 010)
CREATE OR REPLACE FUNCTION booking.masking_command_outbox_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_masking_command_outbox_updated_at
  ON booking.masking_command_outbox;
CREATE TRIGGER trg_masking_command_outbox_updated_at
  BEFORE UPDATE ON booking.masking_command_outbox
  FOR EACH ROW
  EXECUTE FUNCTION booking.masking_command_outbox_updated_at();

-- Role grants (mirrors 045 / 012 pattern, guarded for pre-012 plain-superuser DBs)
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

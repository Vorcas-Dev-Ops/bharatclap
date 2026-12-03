-- 045_number_masking.sql
-- Number masking: virtual numbers, call sessions and call logs
-- Phase A: click-to-call; Phase B adds dial-in routing
--
-- PII note: customer_phone/provider_phone/caller/callee are E.164 snapshots
-- required for call routing (cannot be hashed/tokenized like the bank details
-- in 036). Mitigations instead: raw_payload is stripped after 30 days and
-- logs purged after 180 days by the booking-service masking scheduler
-- (MASKING_RAW_PAYLOAD_RETENTION_DAYS / MASKING_LOG_RETENTION_DAYS).

CREATE SCHEMA IF NOT EXISTS masking;

-- Virtual number pool (Phase B uses this; Phase A references it with NULLable FK)
CREATE TABLE IF NOT EXISTS masking.virtual_numbers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number text NOT NULL UNIQUE,                -- E.164, e.g. +918012345678
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','retired','quarantined')),
  telephony_vendor text NOT NULL DEFAULT 'exotel',
  vendor_ref text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- One call session per active booking
CREATE TABLE IF NOT EXISTS masking.call_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  booking_id uuid NOT NULL,
  virtual_number_id uuid REFERENCES masking.virtual_numbers(id),
  customer_phone text NOT NULL,               -- E.164 snapshot
  provider_phone text NOT NULL,               -- E.164 snapshot
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('pending','active','grace','closed','cancelled')),
  record_calls boolean NOT NULL DEFAULT false,
  blocked boolean NOT NULL DEFAULT false,
  valid_from timestamptz NOT NULL,
  valid_until timestamptz NOT NULL,
  closed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (customer_phone <> provider_phone)
);

-- One live session per booking
CREATE UNIQUE INDEX IF NOT EXISTS uq_session_booking_live
  ON masking.call_sessions (booking_id) WHERE status IN ('pending','active','grace');

-- Routing uniqueness (Phase B: no two live sessions share the same caller on one VN)
CREATE UNIQUE INDEX IF NOT EXISTS uq_live_customer_on_vn
  ON masking.call_sessions (virtual_number_id, customer_phone)
  WHERE status IN ('active','grace') AND virtual_number_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_live_provider_on_vn
  ON masking.call_sessions (virtual_number_id, provider_phone)
  WHERE status IN ('active','grace') AND virtual_number_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS ix_sessions_expiry
  ON masking.call_sessions (status, valid_until);

-- Call detail records
CREATE TABLE IF NOT EXISTS masking.call_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid REFERENCES masking.call_sessions(id),
  vendor_call_id text NOT NULL UNIQUE,         -- idempotency key
  caller text NOT NULL,
  callee text,
  direction text NOT NULL CHECK (direction IN ('dial_in','click_to_call')),
  call_status text NOT NULL,                   -- completed | no-answer | busy | failed | rejected
  duration_sec integer NOT NULL DEFAULT 0,
  recording_url text,
  started_at timestamptz NOT NULL,
  ended_at timestamptz,
  raw_payload jsonb
);

CREATE INDEX IF NOT EXISTS ix_logs_session
  ON masking.call_logs (session_id, started_at DESC);

-- Retention support: purge/strip scans started_at
CREATE INDEX IF NOT EXISTS ix_logs_started_at
  ON masking.call_logs (started_at);

-- ── FK to booking.bookings ────────────────────────────────────────────
-- 008 adds cross-schema FKs as a dedicated step; here the table is new, so
-- the constraint ships with the schema. ON DELETE CASCADE so masking sessions
-- never outlive the booking they belong to (bookings are soft-deleted; the
-- masking scheduler also cancels sessions for cancelled/expired bookings).
-- Orphans are cleaned first so re-application stays idempotent on any
-- environments that ran a pre-FK version of this migration.
DELETE FROM masking.call_logs
 WHERE session_id IS NOT NULL
   AND session_id NOT IN (SELECT id FROM masking.call_sessions);

DELETE FROM masking.call_sessions
 WHERE booking_id NOT IN (SELECT id FROM booking.bookings);

ALTER TABLE masking.call_sessions DROP CONSTRAINT IF EXISTS call_sessions_booking_id_fkey;
ALTER TABLE masking.call_sessions
  ADD CONSTRAINT call_sessions_booking_id_fkey
  FOREIGN KEY (booking_id) REFERENCES booking.bookings(id) ON DELETE CASCADE;

-- ── Role grants (mirrors the per-schema model of 012) ─────────────────
-- Guarded so databases provisioned before 012 (plain superuser dev DBs
-- without service roles) can still apply this migration.
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'bharatclap_migrator') THEN
    EXECUTE 'GRANT USAGE ON SCHEMA masking TO bharatclap_migrator';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA masking TO bharatclap_migrator';
  END IF;

  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'bharatclap_booking') THEN
    EXECUTE 'GRANT USAGE ON SCHEMA masking TO bharatclap_booking';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA masking TO bharatclap_booking';
    EXECUTE 'ALTER DEFAULT PRIVILEGES IN SCHEMA masking GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO bharatclap_booking';
  END IF;
END $$;


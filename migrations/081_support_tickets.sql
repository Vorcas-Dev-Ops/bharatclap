-- 081_support_tickets.sql
-- Turn booking.complaints into the real support-ticket system the web help
-- center and the admin console use:
--  * a ticket may exist without a booking (DROP NOT NULL on booking_id)
--  * human-readable ticket number, category and subject
--  * resolved_at so "when was this closed" is answerable from real data
--  * threaded replies between customers, professionals and admins

ALTER TABLE booking.complaints
  ALTER COLUMN booking_id DROP NOT NULL;

ALTER TABLE booking.complaints
  ADD COLUMN IF NOT EXISTS ticket_number VARCHAR(20) UNIQUE;

ALTER TABLE booking.complaints
  ADD COLUMN IF NOT EXISTS category VARCHAR(40);

ALTER TABLE booking.complaints
  ADD COLUMN IF NOT EXISTS subject TEXT;

ALTER TABLE booking.complaints
  ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ;

-- Backfill stable display numbers for pre-existing rows from their uuid tail.
UPDATE booking.complaints
   SET ticket_number = 'TKT-' || upper(substr(replace(id::text, '-', ''), 1, 8))
 WHERE ticket_number IS NULL;

CREATE INDEX IF NOT EXISTS ix_complaints_user_created
    ON booking.complaints (user_id, created_at DESC);

-- ── complaint_messages (ticket reply thread) ────────────────────────
CREATE TABLE IF NOT EXISTS booking.complaint_messages (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    complaint_id    UUID NOT NULL REFERENCES booking.complaints(id) ON DELETE CASCADE,
    sender_type     VARCHAR(10) NOT NULL
                    CHECK (sender_type IN ('customer', 'provider', 'admin')),
    sender_id       UUID,
    body            TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 4000),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ix_complaint_messages_ticket
    ON booking.complaint_messages (complaint_id, created_at);

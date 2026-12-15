-- 098b_masking_session_version.sql
-- Number-masking: track the booking version each session was created/updated
-- against, so the transactional-outbox command handler (098) can reject stale
-- commands with a 409 instead of applying them out of order.
--
-- When masking-service processes an open_session or cancel_session command
-- from the outbox, it compares the command's booking_version against the
-- stored booking_version on the live session. A lower version means the
-- command was generated from an older booking snapshot and must be ignored.

ALTER TABLE masking.call_sessions
  ADD COLUMN IF NOT EXISTS booking_version integer NOT NULL DEFAULT 0;

COMMENT ON COLUMN masking.call_sessions.booking_version IS
  'Booking version at the time this session was last modified; used by the outbox command handler to reject stale commands.';

-- Index for the version check on the command path (single-row lookup by booking_id)
-- Already covered by uq_session_booking_live; no extra index needed.

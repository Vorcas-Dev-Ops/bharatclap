-- BharatClap PostgreSQL Migration — OTP delivery accounting
-- Owner: auth-service / auth
--
-- WHY THIS EXISTS
-- ---------------
-- An OTP challenge used to be written, and the SMS/email dispatch was fired at
-- it with `void sendMsg91SmsOtp(...).catch(console.error)` while the HTTP
-- response already said "OTP sent successfully". Two consequences:
--
--   1. MSG91 answering `{"type":"success","request_id":...}` only means the
--      request was ACCEPTED for processing — the send happens after. So nobody,
--      including us, could tell an delivered OTP from one that died in the radio
--      network. When users reported "no OTP arriving" there was no record to
--      read back, only a console line that had already scrolled away.
--   2. A rejection (418 IP not whitelisted, 203 sender/DLT, 400 template) was
--      thrown away, so a whole account-level outage looked like a healthy 200.
--
-- These columns make the delivery a first-class, durable fact per challenge:
-- which channel carried it, what the provider finally answered, its request_id
-- (the handle for MSG91's own delivery report / support ticket), how many
-- attempts it took, and when it landed.
--
-- Columns:
--   * delivery_status        pending  — dispatch started, outcome not known yet
--                              accepted — provider accepted the send
--                              failed   — provider rejected it / every attempt errored
--                              skipped  — no real provider configured (local mock)
--   * delivery_provider_id   MSG91 request_id, opaque to us
--   * delivery_provider_code MSG91 numeric error code, kept as text because
--                            their codes are not arithmetic (000/101/418)
--   * delivered_at           set only for an accepted send, so
--                            `delivery_status='accepted' AND delivered_at IS NULL`
--                            is a contradiction the read path can never produce
--
-- Guards:
--   * CHECK on channel/status so a typo in the writer cannot silently create a
--     fifth state that no query filters for.
--   * The partial index serves the one diagnostic anyone actually runs: "what is
--     stuck / failing right now", without scanning history.
--
-- Existing rows are left untouched except already-expired challenges, which are
-- marked 'skipped': their outcome is genuinely unknowable, and leaving them
-- 'pending' would put long-dead rows into the stuck-OTP query forever.

BEGIN;

ALTER TABLE auth.otp_challenges
    ADD COLUMN IF NOT EXISTS delivery_channel      VARCHAR(10),
    ADD COLUMN IF NOT EXISTS delivery_status       VARCHAR(16) NOT NULL DEFAULT 'pending',
    ADD COLUMN IF NOT EXISTS delivery_provider_id  TEXT,
    ADD COLUMN IF NOT EXISTS delivery_provider_code VARCHAR(10),
    ADD COLUMN IF NOT EXISTS delivery_error        TEXT,
    ADD COLUMN IF NOT EXISTS delivery_attempts     SMALLINT    NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS delivered_at          TIMESTAMPTZ;

ALTER TABLE auth.otp_challenges
    DROP CONSTRAINT IF EXISTS otp_challenges_delivery_channel_check;
ALTER TABLE auth.otp_challenges
    ADD CONSTRAINT otp_challenges_delivery_channel_check
    CHECK (delivery_channel IS NULL OR delivery_channel IN ('sms', 'email'));

ALTER TABLE auth.otp_challenges
    DROP CONSTRAINT IF EXISTS otp_challenges_delivery_status_check;
ALTER TABLE auth.otp_challenges
    ADD CONSTRAINT otp_challenges_delivery_status_check
    CHECK (delivery_status IN ('pending', 'accepted', 'failed', 'skipped'));

-- Challenges that expired before this column existed can never report an
-- outcome; classify them as 'skipped' rather than pretending they are in flight.
UPDATE auth.otp_challenges
   SET delivery_status = 'skipped',
       delivery_error  = 'challenge predates delivery tracking'
 WHERE expires_at < NOW();

-- "What is failing or stuck right now?" — the only query that reads these rows
-- under pressure, so it must not scan the whole table.
CREATE INDEX IF NOT EXISTS ix_otp_delivery_not_accepted
    ON auth.otp_challenges (created_at DESC, delivery_status)
    WHERE delivery_status IN ('pending', 'failed');

COMMIT;

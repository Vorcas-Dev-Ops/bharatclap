-- BharatClap PostgreSQL Migration — auth-service transactional email OUTBOX
-- Owner: auth-service / auth
--
-- WHY THIS EXISTS
-- ---------------
-- auth-service enqueues transactional email (e.g. the password-change
-- confirmation) by POSTing to notification-service's /api/notifications/email.
-- That single HTTP hop was fire-and-forget: if notification-service was down at
-- the moment of the call, the email was simply lost. The durable queue and the
-- notification.email_deliveries table only protect the mail AFTER
-- notification-service has received and recorded the request — they do nothing
-- for the producer's own hop.
--
-- This table makes the producer side durable too. Every intended send is first
-- written here; a poller then delivers it to notification-service with capped
-- exponential backoff + jitter, surviving an auth-service restart. Because the
-- idempotency key is carried through, a retry that lands after notification-
-- service already recorded the mail is deduplicated downstream too — an email is
-- never sent twice by this mechanism.
--
-- Status model:
--   pending — awaiting (re)delivery to notification-service
--   sent    — notification-service accepted + recorded it (2xx)
--   dead    — exhausted retries; surfaced for operator action (see last_error)

BEGIN;

CREATE TABLE IF NOT EXISTS auth.email_outbox (
  id               UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Business key (event id / user+bucket). Same key => no second intended send.
  idempotency_key  TEXT,
  destination      TEXT        NOT NULL DEFAULT '/api/notifications/email',
  -- The exact JSON body to POST to notification-service.
  payload          JSONB       NOT NULL,
  status           VARCHAR(16) NOT NULL DEFAULT 'pending',
  attempts         SMALLINT    NOT NULL DEFAULT 0,
  max_attempts     SMALLINT    NOT NULL DEFAULT 8,
  last_error       TEXT,
  -- Poller gate: only rows with next_attempt_at <= NOW() are (re)tried.
  next_attempt_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sent_at          TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE auth.email_outbox
    DROP CONSTRAINT IF EXISTS email_outbox_status_check;
ALTER TABLE auth.email_outbox
    ADD CONSTRAINT email_outbox_status_check
    CHECK (status IN ('pending', 'sent', 'dead'));

-- One intended send per logical email. '' is treated as "no key" (keyless sends
-- never collide) via the repository normalising empty to NULL.
CREATE UNIQUE INDEX IF NOT EXISTS uq_email_outbox_idempotency
    ON auth.email_outbox (idempotency_key)
    WHERE idempotency_key IS NOT NULL AND idempotency_key <> '';

-- The poller's read path: pending rows whose backoff window has elapsed.
CREATE INDEX IF NOT EXISTS ix_email_outbox_due
    ON auth.email_outbox (next_attempt_at)
    WHERE status = 'pending';

COMMENT ON TABLE auth.email_outbox IS
  'Durable producer-side outbox so a transactional email survives notification-service being down at send time.';

COMMIT;

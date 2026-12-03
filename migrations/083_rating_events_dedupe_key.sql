-- 083_rating_events_dedupe_key.sql
-- Idempotency for rating delivery.
--
-- provider.rating_events is the only table in this schema with nothing but a
-- surrogate primary key, yet internal /provider/submit-rating has always been
-- written to dedupe on (provider_id, booking_id) and branch on SQLSTATE 23505.
-- With no such constraint the branch was dead: a redelivered outbox row (the
-- poller puts a failed delivery back to PENDING and picks it up again)
-- incremented rating_sum / rating_count a second time.
--
-- 082 is the latest shipped migration, so this is 083.

-- Collapse rows that are already duplicated, keeping the earliest insert per
-- (provider, booking). Without this the unique index below cannot be built.
DELETE FROM provider.rating_events a
 USING provider.rating_events b
 WHERE a.provider_id = b.provider_id
   AND a.booking_id  = b.booking_id
   AND a.created_at > b.created_at;

DELETE FROM provider.rating_events a
 USING provider.rating_events b
 WHERE a.provider_id = b.provider_id
   AND a.booking_id  = b.booking_id
   AND a.created_at = b.created_at
   AND a.id > b.id;

CREATE UNIQUE INDEX IF NOT EXISTS ux_rating_events_provider_booking
    ON provider.rating_events (provider_id, booking_id);

COMMENT ON INDEX provider.ux_rating_events_provider_booking IS
  'One rating event per booking per provider. Dedupe key for internal /provider/submit-rating; recompute-rating upserts through it.';

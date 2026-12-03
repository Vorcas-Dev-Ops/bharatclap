-- BharatClap PostgreSQL Migration — catalog read indexes, payment idempotency key,
-- and slow-query instrumentation support.
-- Owner: catalog-service / payment-service / platform
--
-- Why this exists:
--
-- 1. catalog.subservices had no index on service_id and catalog.services had no
--    index on category_id, while the catalog read path groups subservices by
--    service and counts services by category. The rewrite in
--    catalog-service/src/repositories/serviceRepository.ts and
--    categoryRepository.ts turns the per-row correlated COUNT into a single
--    grouped aggregate; these indexes are what make that aggregate an
--    index-only scan instead of a heap scan.
--
-- 2. The content tables (service_steps / service_faqs / service_aftercare_tips)
--    only carried a partial index on (service_id, display_order) WHERE is_active.
--    Any lookup that does not filter on is_active -- for example
--    "SELECT image FROM catalog.service_steps WHERE service_id = $1 AND image
--    IS NOT NULL" -- could not use it and fell back to a sequential scan.
--
-- 3. payment.payments had no idempotency key, so a retried
--    POST /api/payments/create-order could create a second live gateway order
--    against the same booking. The key is stored with the user so a replay
--    returns the original order instead of creating a new one.
--
-- 4. pg_stat_statements gives the database-side view of slow queries. It only
--    records data when PostgreSQL is started with
--    shared_preload_libraries=pg_stat_statements, which docker-compose.yml now
--    does. The extension itself is created here so the view exists as soon as
--    the server is restarted with the preload in place.
--
-- Index builds use the default (non-concurrent) form so the file can run
-- inside a transaction block. On a production-sized table, run
-- CREATE INDEX CONCURRENTLY outside a transaction instead.

BEGIN;

-- ── catalog: read-path indexes ─────────────────────────────────────────────

CREATE INDEX IF NOT EXISTS ix_subservices_service_id
  ON catalog.subservices (service_id);

CREATE INDEX IF NOT EXISTS ix_subservices_name_lower
  ON catalog.subservices (lower(subservice_name));

CREATE INDEX IF NOT EXISTS ix_services_category_id
  ON catalog.services (category_id);

CREATE INDEX IF NOT EXISTS ix_service_steps_service_id
  ON catalog.service_steps (service_id);

CREATE INDEX IF NOT EXISTS ix_service_faqs_service_id
  ON catalog.service_faqs (service_id);

CREATE INDEX IF NOT EXISTS ix_service_aftercare_tips_service_id
  ON catalog.service_aftercare_tips (service_id);

-- ── payment: idempotency key for gateway order creation ────────────────────

ALTER TABLE payment.payments
  ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(255);

CREATE UNIQUE INDEX IF NOT EXISTS ux_payment_idempotency
  ON payment.payments (user_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

COMMENT ON COLUMN payment.payments.idempotency_key IS
  'Client-supplied Idempotency-Key for POST /api/payments/create-order. A replay with the same key returns the original Razorpay order.';

-- ── platform: database-side slow query statistics ──────────────────────────

CREATE EXTENSION IF NOT EXISTS pg_stat_statements;

COMMIT;
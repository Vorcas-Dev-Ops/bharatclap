-- BharatClap Migration — System logs on PostgreSQL + UUID lookup helper.
--
-- Replaces the last MongoDB runtime dependency (the Mongoose SystemLog model
-- behind shared logWriter / logRoutes) with a PostgreSQL table, and adds the
-- helper used to prefer UUID resolution over legacy ObjectId strings.
--
-- Non-destructive: creates only. No legacy_mongo_id column, index or lookup is
-- touched here — that purge is a separate, separately-approved phase.

-- ══════════════════════════════════════════════════════════════════════
-- 1. logs.system_logs — where shared writeLog() lands
-- ══════════════════════════════════════════════════════════════════════
CREATE SCHEMA IF NOT EXISTS logs;

CREATE TABLE IF NOT EXISTS logs.system_logs (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    level           VARCHAR(10)  NOT NULL CHECK (level IN ('info', 'warn', 'error')),
    category        VARCHAR(20)  NOT NULL CHECK (category IN ('system', 'provider', 'user')),
    service         TEXT         NOT NULL,
    message         TEXT         NOT NULL,
    error_code      TEXT,
    stack           TEXT,
    path            TEXT,
    method          VARCHAR(10),
    correlation_id  TEXT,
    meta            JSONB        NOT NULL DEFAULT '{}'::jsonb,
    created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- Admin query pattern: filter by category, sort by time.
CREATE INDEX IF NOT EXISTS ix_system_logs_category_created
    ON logs.system_logs (category, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_system_logs_created
    ON logs.system_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS ix_system_logs_level_created
    ON logs.system_logs (level, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_system_logs_service_created
    ON logs.system_logs (service, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_system_logs_correlation
    ON logs.system_logs (correlation_id) WHERE correlation_id IS NOT NULL;

-- 30-day retention, replacing the Mongo TTL index (expireAfterSeconds: 2592000).
-- Call from the existing cron sweep: SELECT logs.prune_system_logs();
CREATE OR REPLACE FUNCTION logs.prune_system_logs(retain_days INTEGER DEFAULT 30)
RETURNS INTEGER AS $$
DECLARE
    removed INTEGER;
BEGIN
    IF retain_days IS NULL OR retain_days < 1 THEN
        RAISE EXCEPTION 'prune_system_logs: retain_days must be >= 1';
    END IF;

    DELETE FROM logs.system_logs
     WHERE created_at < NOW() - (retain_days || ' days')::interval;

    GET DIAGNOSTICS removed = ROW_COUNT;
    RETURN removed;
END;
$$ LANGUAGE plpgsql;

-- ══════════════════════════════════════════════════════════════════════
-- 2. public.try_uuid(text) — cast without ever raising
-- ══════════════════════════════════════════════════════════════════════
-- Lets a lookup keep its UUID primary path while still accepting a legacy
-- ObjectId string, without `id::text = $1` (which discards the primary key
-- index) and without a cast error on non-UUID input:
--
--   WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1
--
CREATE OR REPLACE FUNCTION public.try_uuid(candidate TEXT)
RETURNS UUID AS $$
BEGIN
    IF candidate IS NULL OR candidate = '' THEN
        RETURN NULL;
    END IF;
    RETURN candidate::uuid;
EXCEPTION
    WHEN invalid_text_representation THEN
        RETURN NULL;
END;
$$ LANGUAGE plpgsql IMMUTABLE;

COMMENT ON FUNCTION public.try_uuid(TEXT)
    IS 'Casts a text identifier to UUID, returning NULL instead of raising. Used to keep UUID lookups index-friendly while legacy ObjectId strings are still accepted.';

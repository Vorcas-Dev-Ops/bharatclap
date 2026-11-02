-- 038b_pricing_quotes_indexes.sql
-- BharatClap Migration — Validation and Concurrent Indexes for pricing_quotes
-- Must run outside an explicit transaction block for CREATE INDEX CONCURRENTLY

-- 1. Validate foreign key separately without full table write-lock
ALTER TABLE booking.pricing_quotes VALIDATE CONSTRAINT fk_pricing_quotes_booking;

-- 2. Drop any invalid indexes left behind by previous aborted runs
DO $$
DECLARE
    r RECORD;
BEGIN
    FOR r IN (
        SELECT indexrelid::regclass AS idxname
        FROM pg_index
        WHERE indisvalid = FALSE
          AND indrelid = 'booking.pricing_quotes'::regclass
    ) LOOP
        EXECUTE 'DROP INDEX IF EXISTS ' || r.idxname;
    END LOOP;
END $$;

-- 3. Unique index ensuring one booking consumes at most one quote
CREATE UNIQUE INDEX IF NOT EXISTS ux_pricing_quotes_booking_id
    ON booking.pricing_quotes (booking_id)
    WHERE booking_id IS NOT NULL;

-- 4. Lookup index for active user quotes
CREATE INDEX IF NOT EXISTS ix_pricing_quotes_user_lookup
    ON booking.pricing_quotes (quote_id, user_id);

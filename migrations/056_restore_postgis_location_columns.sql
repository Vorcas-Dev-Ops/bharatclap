-- 056_restore_postgis_location_columns.sql
-- BharatClap Migration — restore the PostGIS geography columns and GIST indexes
-- that 001_auth.sql and 004_provider.sql declare but that the deployed schema
-- never received.
--
-- Why this exists
-- ---------------
-- 001 and 004 declare five `geography(Point, 4326)` columns and four GIST
-- indexes. The live database has the parallel `latitude`/`longitude` DOUBLE
-- PRECISION columns that the services actually read and write, but none of the
-- geography columns and none of the GIST indexes. That makes 001 and 004
-- unreconcilable as written:
--
--   * provider-service writes `provider.providers.live_location`
--     (providerRepository.ts) and `auth.locations.location`
--     (locationRepository.ts) — both statements fail today, so provider
--     location updates, location CRUD and dispatch radius search are broken;
--   * a reconciliation pass that trusts the migration files would record 001
--     and 004 as applied while four GIST indexes and five columns do not exist.
--
-- This migration finishes the job that 001/004 described, using the latitude and
-- longitude values already stored on every one of these tables, so that the
-- recorded schema matches the declared schema. It is additive and idempotent:
-- re-running it is a no-op.
--
-- Safety: no table is dropped, no column is dropped, no row is deleted. NOT NULL
-- is only applied to a table whose rows have all been backfilled; if a row
-- cannot be converted the migration raises a WARNING instead of failing, and the
-- verification report will still show the divergence.

BEGIN;

CREATE EXTENSION IF NOT EXISTS postgis;

-- ── helper: backfill geography from the existing lat/lng pair ─────────────────
-- Null-safe: rows without coordinates stay NULL (and therefore keep the column
-- nullable, which the NOT NULL guard below reports).

-- ── 1. auth.addresses ────────────────────────────────────────────────────────
ALTER TABLE auth.addresses ADD COLUMN IF NOT EXISTS location geography(Point, 4326);

UPDATE auth.addresses
   SET location = ST_SetSRID(ST_MakePoint(longitude, latitude), 4326)::geography
 WHERE location IS NULL
   AND latitude IS NOT NULL
   AND longitude IS NOT NULL;

CREATE INDEX IF NOT EXISTS ix_address_location ON auth.addresses USING GIST (location);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM auth.addresses WHERE location IS NULL) THEN
    ALTER TABLE auth.addresses ALTER COLUMN location SET NOT NULL;
  ELSE
    RAISE WARNING 'auth.addresses.location left nullable: % row(s) have no coordinates',
      (SELECT count(*) FROM auth.addresses WHERE location IS NULL);
  END IF;
END $$;

-- ── 2. auth.locations (serviceable areas) ────────────────────────────────────
ALTER TABLE auth.locations ADD COLUMN IF NOT EXISTS location geography(Point, 4326);

UPDATE auth.locations
   SET location = ST_SetSRID(ST_MakePoint(longitude, latitude), 4326)::geography
 WHERE location IS NULL
   AND latitude IS NOT NULL
   AND longitude IS NOT NULL;

CREATE INDEX IF NOT EXISTS ix_locations_geo ON auth.locations USING GIST (location);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM auth.locations WHERE location IS NULL) THEN
    ALTER TABLE auth.locations ALTER COLUMN location SET NOT NULL;
  ELSE
    RAISE WARNING 'auth.locations.location left nullable: % row(s) have no coordinates',
      (SELECT count(*) FROM auth.locations WHERE location IS NULL);
  END IF;
END $$;

-- ── 3. provider.providers.live_location (nullable by design) ─────────────────
-- `provider.providers` carries no latitude/longitude pair — the last fix lives
-- only in `live_location` plus `live_location_updated_at` — so there is nothing
-- to backfill and the column is created empty.
ALTER TABLE provider.providers ADD COLUMN IF NOT EXISTS live_location geography(Point, 4326);

CREATE INDEX IF NOT EXISTS ix_provider_location ON provider.providers USING GIST (live_location);

-- ── 4. provider.provider_locations ───────────────────────────────────────────
ALTER TABLE provider.provider_locations ADD COLUMN IF NOT EXISTS location geography(Point, 4326);

UPDATE provider.provider_locations
   SET location = ST_SetSRID(ST_MakePoint(longitude, latitude), 4326)::geography
 WHERE location IS NULL
   AND latitude IS NOT NULL
   AND longitude IS NOT NULL;

CREATE INDEX IF NOT EXISTS ix_provider_loc_geo ON provider.provider_locations USING GIST (location);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM provider.provider_locations WHERE location IS NULL) THEN
    ALTER TABLE provider.provider_locations ALTER COLUMN location SET NOT NULL;
  ELSE
    RAISE WARNING 'provider.provider_locations.location left nullable: % row(s) have no coordinates',
      (SELECT count(*) FROM provider.provider_locations WHERE location IS NULL);
  END IF;
END $$;

-- ── 5. provider.provider_location_history ────────────────────────────────────
ALTER TABLE provider.provider_location_history ADD COLUMN IF NOT EXISTS location geography(Point, 4326);

UPDATE provider.provider_location_history
   SET location = ST_SetSRID(ST_MakePoint(longitude, latitude), 4326)::geography
 WHERE location IS NULL
   AND latitude IS NOT NULL
   AND longitude IS NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM provider.provider_location_history WHERE location IS NULL) THEN
    ALTER TABLE provider.provider_location_history ALTER COLUMN location SET NOT NULL;
  ELSE
    RAISE WARNING 'provider.provider_location_history.location left nullable: % row(s) have no coordinates',
      (SELECT count(*) FROM provider.provider_location_history WHERE location IS NULL);
  END IF;
END $$;

COMMENT ON COLUMN auth.addresses.location IS
  'PostGIS point derived from latitude/longitude; declared by 001_auth.sql and restored by 056.';
COMMENT ON COLUMN auth.locations.location IS
  'PostGIS point for the serviceable area; declared by 001_auth.sql and restored by 056.';
COMMENT ON COLUMN provider.providers.live_location IS
  'Last dispatched location; nullable until the partner reports a GPS fix (004_provider.sql).';
COMMENT ON COLUMN provider.provider_locations.location IS
  'PostGIS point for the partner service location (004_provider.sql).';
COMMENT ON COLUMN provider.provider_location_history.location IS
  'PostGIS point for the historic partner location (004_provider.sql).';

COMMIT;

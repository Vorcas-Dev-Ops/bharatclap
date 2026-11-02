-- 041_serviceability_engine.sql
-- BharatClap Migration — Hybrid PostGIS/Pincode Serviceability Engine
-- Depends on: 040 (catalog.cities), 000 (PostGIS extension)

BEGIN;

-- ── 1. Enrich catalog.cities ──────────────────────────────────────────────────
-- Add status enum, name aliases (for fuzzy matching), and launch_date.
-- Migrate is_active → status, then drop is_active.

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'city_status') THEN
        CREATE TYPE city_status AS ENUM ('LIVE', 'COMING_SOON', 'PAUSED', 'HIDDEN');
    END IF;
END $$;

ALTER TABLE catalog.cities
    ADD COLUMN IF NOT EXISTS status      city_status NOT NULL DEFAULT 'COMING_SOON',
    ADD COLUMN IF NOT EXISTS aliases     TEXT[]      NOT NULL DEFAULT '{}',
    ADD COLUMN IF NOT EXISTS launch_date DATE;

-- Backfill: is_active=true → LIVE, else COMING_SOON
UPDATE catalog.cities SET status = 'LIVE'        WHERE is_active = TRUE  AND status = 'COMING_SOON';
-- ponytail: is_active kept for now; drop after confirming no code reads it.

-- Backfill aliases for known variations
UPDATE catalog.cities SET aliases = ARRAY['Bangalore', 'Bengaluru'] WHERE code = 'BLR';
UPDATE catalog.cities SET aliases = ARRAY['Bombay', 'Mumbai']       WHERE code = 'BOM';
UPDATE catalog.cities SET aliases = ARRAY['Delhi', 'New Delhi', 'NCR', 'Noida', 'Gurugram', 'Gurgaon'] WHERE code = 'DEL';
UPDATE catalog.cities SET aliases = ARRAY['Madras', 'Chennai']      WHERE code = 'MAA';
UPDATE catalog.cities SET aliases = ARRAY['Secunderabad', 'Hyderabad'] WHERE code = 'HYD';
UPDATE catalog.cities SET aliases = ARRAY['Pune', 'Poona']          WHERE code = 'PNQ';
UPDATE catalog.cities SET aliases = ARRAY['Calcutta', 'Kolkata']    WHERE code = 'CCU';

-- Ensure only Bengaluru is LIVE initially
UPDATE catalog.cities SET status = 'LIVE' WHERE code = 'BLR';

-- GIN index for alias lookups (array containment)
CREATE INDEX IF NOT EXISTS ix_cities_aliases ON catalog.cities USING GIN (aliases);

-- ── 2. catalog.service_areas ──────────────────────────────────────────────────
-- Hybrid: polygon (PostGIS) + pincode fallback.
-- Priority determines precedence when areas overlap (higher wins).

CREATE TABLE IF NOT EXISTS catalog.service_areas (
    id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    city_id     UUID        NOT NULL REFERENCES catalog.cities(id),
    name        TEXT        NOT NULL,                              -- e.g. 'Koramangala', 'Indiranagar'
    polygon     GEOGRAPHY(MultiPolygon, 4326),                    -- NULL if pincode-only fallback
    pincodes    TEXT[]      NOT NULL DEFAULT '{}',                 -- fallback when polygon is NULL or secondary match
    priority    INTEGER     NOT NULL DEFAULT 0,                    -- higher = wins overlap
    status      VARCHAR(10) NOT NULL DEFAULT 'active'
                CHECK (status IN ('active', 'paused', 'inactive')),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    -- D8: Enforce geometry validity, geometry type, and SRID 4326
    CONSTRAINT ck_service_area_valid_polygon
        CHECK (
            polygon IS NULL OR (
                ST_IsValid(polygon::geometry) AND
                ST_GeometryType(polygon::geometry) IN ('ST_Polygon', 'ST_MultiPolygon') AND
                ST_SRID(polygon::geometry) = 4326
            )
        ),
    -- Active zones must have at least one defined boundary (polygon or non-empty pincodes)
    CONSTRAINT ck_service_area_active_boundary
        CHECK (
            status != 'active' OR (polygon IS NOT NULL OR cardinality(pincodes) > 0)
        )
);

-- Spatial index for polygon containment checks (ST_Covers)
CREATE INDEX IF NOT EXISTS ix_service_areas_geo
    ON catalog.service_areas USING GIST (polygon);

-- Pincode array lookup
CREATE INDEX IF NOT EXISTS ix_service_areas_pincodes
    ON catalog.service_areas USING GIN (pincodes);

-- Fast lookups by city
CREATE INDEX IF NOT EXISTS ix_service_areas_city
    ON catalog.service_areas (city_id) WHERE status = 'active';

-- ── 3. catalog.service_area_services ──────────────────────────────────────────
-- Per-area service availability toggle. If a row exists and is_enabled=true,
-- the service is available in that area. If no rows exist for an area,
-- ALL city-level services are assumed available (opt-out model).

CREATE TABLE IF NOT EXISTS catalog.service_area_services (
    service_area_id UUID NOT NULL REFERENCES catalog.service_areas(id),
    service_id      UUID NOT NULL REFERENCES catalog.services(id),
    is_enabled      BOOLEAN NOT NULL DEFAULT TRUE,
    PRIMARY KEY (service_area_id, service_id)
);

-- ── 4. catalog.waitlist ───────────────────────────────────────────────────────
-- DPDP Act 2023 compliant: explicit consent tracking, withdrawal support.

CREATE TABLE IF NOT EXISTS catalog.waitlist (
    id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id         UUID,                                          -- NULL for anonymous waitlist
    mobile          TEXT,                                          -- for SMS notification
    email           TEXT,                                          -- for email notification
    city_id         UUID        NOT NULL REFERENCES catalog.cities(id),
    pincode         TEXT,
    latitude        DOUBLE PRECISION,
    longitude       DOUBLE PRECISION,
    consent_given   BOOLEAN     NOT NULL DEFAULT FALSE,
    consent_text    TEXT        NOT NULL DEFAULT 'I agree to receive launch notifications for this area.',
    consent_at      TIMESTAMPTZ,
    withdrawn_at    TIMESTAMPTZ,                                   -- DPDP: consent withdrawal
    notified_at     TIMESTAMPTZ,                                   -- when launch notification was sent
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Deduplicate: one active waitlist entry per user per city
CREATE UNIQUE INDEX IF NOT EXISTS ux_waitlist_user_city
    ON catalog.waitlist (user_id, city_id)
    WHERE user_id IS NOT NULL AND withdrawn_at IS NULL;

-- Deduplicate: one active waitlist entry per mobile per city (anonymous)
CREATE UNIQUE INDEX IF NOT EXISTS ux_waitlist_mobile_city
    ON catalog.waitlist (mobile, city_id)
    WHERE user_id IS NULL AND mobile IS NOT NULL AND withdrawn_at IS NULL;

-- Admin: count waitlisted users per city
CREATE INDEX IF NOT EXISTS ix_waitlist_city
    ON catalog.waitlist (city_id) WHERE withdrawn_at IS NULL;

COMMIT;

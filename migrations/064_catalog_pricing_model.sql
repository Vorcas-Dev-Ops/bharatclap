-- 064_catalog_pricing_model.sql
-- BharatClap PostgreSQL Migration — item-pricing model on subservices
-- Owner: catalog-service / booking pricing owner
-- Design: docs/catalog-pricing-redesign.md (§2.2, owner-approved 2026-11-17)
--
-- Adds a per-subservice pricing-model discriminator + JSONB config so
-- TimeBlockPricing (hourly jobs) can exist alongside the current flat
-- base_price model. Additive only: default 'fixed_package' + empty config
-- reproduces today's behaviour byte-for-byte.
--
--   * subservices.pricing_model_type / pricing_config — item pricing lane
--   * subservice_option_groups — subservice-scoped owned choice sets
--   * subservice_addons — shared catalog.accessories referenced per
--     subservice; accessories carry price/availability but no duration,
--     so the extra-time delta lives on the join row.
--
-- NOTE: no "fixed_package requires base_price" CHECK is added on purpose —
-- base_price is NULLABLE today because has_packages subservices price via
-- catalog.subservice_packages; adding that guard would break live rows.

BEGIN;

ALTER TABLE catalog.subservices
    ADD COLUMN IF NOT EXISTS pricing_model_type TEXT NOT NULL DEFAULT 'fixed_package',
    ADD COLUMN IF NOT EXISTS pricing_config JSONB NOT NULL DEFAULT '{}'::jsonb;

-- Named guards (drop+add keeps this script re-runnable; ADD CONSTRAINT has
-- no IF NOT EXISTS for table CHECKs).
ALTER TABLE catalog.subservices
    DROP CONSTRAINT IF EXISTS subservices_pricing_model_type_check;
ALTER TABLE catalog.subservices
    ADD CONSTRAINT subservices_pricing_model_type_check
    CHECK (pricing_model_type IN ('fixed_package', 'time_block'));

-- Shape guard: a time_block subservice must carry a valid config; fixed_package
-- keeps using base_price/duration columns as before.
ALTER TABLE catalog.subservices
    ADD CONSTRAINT subservices_time_block_config_check
    CHECK (
        pricing_model_type <> 'time_block'
        OR (
            jsonb_typeof(pricing_config -> 'rate_per_hour') = 'number'
            AND (pricing_config ->> 'rate_per_hour')::numeric > 0
            AND jsonb_typeof(pricing_config -> 'min_minutes') = 'number'
            AND jsonb_typeof(pricing_config -> 'max_minutes') = 'number'
            AND (pricing_config ->> 'min_minutes')::numeric <= (pricing_config ->> 'max_minutes')::numeric
        )
    );

-- Option groups (choices like "oil type", "mode") — subservice-scoped, owned.
CREATE TABLE IF NOT EXISTS catalog.subservice_option_groups (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    subservice_id  UUID NOT NULL REFERENCES catalog.subservices(id) ON DELETE CASCADE,
    name           TEXT NOT NULL,
    required       BOOLEAN NOT NULL DEFAULT TRUE,
    choices        JSONB NOT NULL DEFAULT '[]'::jsonb,  -- [{id,label,price_delta,extra_minutes}]
    sort_order     INTEGER NOT NULL DEFAULT 0,
    UNIQUE (subservice_id, name)
);

-- Add-on references: reuse catalog.accessories as the shared AddOn entity;
-- this join table lets a subservice reference a subset (aggregation, not copies).
-- NOTE (verified): accessories have price/status but NO duration semantics, so
-- the per-reference selection delta (extra minutes) lives on the join row.
CREATE TABLE IF NOT EXISTS catalog.subservice_addons (
    subservice_id  UUID NOT NULL REFERENCES catalog.subservices(id) ON DELETE CASCADE,
    accessory_id   UUID NOT NULL REFERENCES catalog.accessories(id),
    extra_minutes  INTEGER NOT NULL DEFAULT 0 CHECK (extra_minutes >= 0),
    sort_order     INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (subservice_id, accessory_id)
);

COMMIT;

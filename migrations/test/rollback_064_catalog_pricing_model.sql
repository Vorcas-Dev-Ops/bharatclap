-- rollback_064_catalog_pricing_model.sql
-- MANUAL / CI ROLLBACK for migration 064. NOT part of the auto-runner.
--
-- ┌────────────────────────────────────────────────────────────────────────┐
-- │ WARNING: drops the pricing-model columns and the two new tables. Any   │
-- │ time_block subservice configured since 064 loses its config; export    │
-- │ catalog.subservices WHERE pricing_model_type='time_block' first.       │
-- │ Existing fixed_package behaviour is unaffected by the rollback itself  │
-- │ (the columns did not exist before 064).                                │
-- │ Run only immediately after a failed 064 apply, or on a test DB.        │
-- └────────────────────────────────────────────────────────────────────────┘

BEGIN;

DROP TABLE IF EXISTS catalog.subservice_addons;
DROP TABLE IF EXISTS catalog.subservice_option_groups;

ALTER TABLE catalog.subservices
    DROP CONSTRAINT IF EXISTS subservices_pricing_model_type_check;
ALTER TABLE catalog.subservices
    DROP CONSTRAINT IF EXISTS subservices_time_block_config_check;

ALTER TABLE catalog.subservices
    DROP COLUMN IF EXISTS pricing_config,
    DROP COLUMN IF EXISTS pricing_model_type;

COMMIT;

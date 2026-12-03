-- 090_lead_package_catalog_fields.sql
-- BharatClap Migration — lead package catalogue fields the admin panel edits.
--
-- WHY THIS EXISTS
-- ---------------
-- The admin "Lead Package Management" screen (and its create/edit modal) has
-- always sent and rendered these fields:
--
--     description, bonusLeads, validityDays, hasPriorityDispatch, badgeText
--
-- but provider.lead_packages only ever had (id, name, credits, price, currency,
-- status, legacy_mongo_id, created_at, updated_at). The create/update
-- endpoints therefore silently DROPPED everything the admin typed, and the
-- list endpoint returned a row the screen could not read (it looks for
-- `isActive`, the table stores `status`).
--
-- This migration gives the table the columns the product surface has been
-- editing all along, so the stored package and the rendered package are the
-- same thing. It adds columns only — no existing data is rewritten and no
-- existing column is renamed or dropped.
--
-- INVARIANTS
--   * `status` stays the single source of truth for published / disabled.
--     `isActive` in the API is a derived alias of it, never a second truth.
--   * bonus_leads is a BONUS on top of `credits`; it can never be negative.
--   * validity_days is always a positive number of days.
--
-- The provider-service owns provider.* and writes these columns, so no
-- cross-schema grant is needed here.

BEGIN;

ALTER TABLE provider.lead_packages
    ADD COLUMN IF NOT EXISTS description           TEXT,
    ADD COLUMN IF NOT EXISTS bonus_leads           INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS validity_days         INTEGER NOT NULL DEFAULT 30,
    ADD COLUMN IF NOT EXISTS has_priority_dispatch BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS badge_text             TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint
     WHERE conname = 'ck_lead_packages_bonus_leads'
       AND conrelid = 'provider.lead_packages'::regclass
  ) THEN
    ALTER TABLE provider.lead_packages
      ADD CONSTRAINT ck_lead_packages_bonus_leads CHECK (bonus_leads >= 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint
     WHERE conname = 'ck_lead_packages_validity_days'
       AND conrelid = 'provider.lead_packages'::regclass
  ) THEN
    ALTER TABLE provider.lead_packages
      ADD CONSTRAINT ck_lead_packages_validity_days CHECK (validity_days > 0);
  END IF;
END
$$;

COMMENT ON COLUMN provider.lead_packages.description IS
    'Admin-authored package description shown to providers in the package shop.';
COMMENT ON COLUMN provider.lead_packages.bonus_leads IS
    'Leads granted on top of `credits` when the package is bought.';
COMMENT ON COLUMN provider.lead_packages.validity_days IS
    'Number of days the granted leads stay valid.';
COMMENT ON COLUMN provider.lead_packages.has_priority_dispatch IS
    'TRUE = buyers get a dispatch ranking boost while the package is active.';
COMMENT ON COLUMN provider.lead_packages.badge_text IS
    'Optional marketing badge shown on the package card (e.g. "Best Value").';

COMMIT;

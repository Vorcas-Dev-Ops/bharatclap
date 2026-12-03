-- 077_key_making_category.sql
-- Gives locksmith work its own top-level category instead of hiding it inside
-- Carpenter. Migration 075 seeded "Key Making" as a service under the carpenter
-- category; on the site that meant the only way to reach a key cut was to browse
-- doors and cupboards. The trade is distinct enough to stand on its own tile.
--
--   * creates catalog.categories 'Key Making & Locksmith'
--   * re-parents the existing 'key-making' service onto it
--
-- The service keeps its id, so all six catalog.subservices rows underneath move
-- with it and no booking, pricing or provider reference has to be touched.
--
-- Nothing else in the database is scoped to a category today: catalog.commissions,
-- catalog.time_slot_rules, catalog.accessories, catalog.coupon_allowed_categories,
-- booking.refund_policies, payment.refund_policies, provider.category_dispatch_rules,
-- provider.lead_fee_configs, provider.dispatch_settings and provider.category_snapshots
-- hold zero rows for ANY category (catalog.fee_rules has one row and its category_id
-- is NULL, i.e. global), so there is no per-category money or dispatch configuration
-- to mirror. Verified before writing this file rather than assumed.
--
-- Idempotent: the INSERT is guarded on slug, the UPDATE is guarded on the current
-- category_id, and a DO block asserts the end state instead of letting a silent
-- no-op pass. Wrapped in one transaction so a failed assertion rolls the category
-- and the re-parent back. On a database where 075 has not run this creates an empty
-- category and the service checks are skipped, since there is nothing to move.
--
-- NOTE on the artwork: catalog-service stores uploads under a gitignored tree
-- (uploads/ in .gitignore), so the icon path below names a file that exists on the
-- machine where it was generated. On another environment the tile falls back to the
-- lucide glyph in CategoryArt until an admin re-uploads the category image; the row
-- itself is still correct.

BEGIN;

-- ---------------------------------------------------------------------------
-- Category
-- ---------------------------------------------------------------------------
INSERT INTO catalog.categories (name, slug, description, icon, image, status)
SELECT 'Key Making & Locksmith', 'key-making-locksmith',
       'House, vehicle and padlock keys cut at your door, plus emergency lock opening.',
       '/uploads/categories/key-making-locksmith-7886916e-9bc0-4186-aa7e-88b0ea34f739.webp',
       '/uploads/categories/key-making-locksmith-7886916e-9bc0-4186-aa7e-88b0ea34f739.webp',
       'active'
WHERE NOT EXISTS (
  SELECT 1 FROM catalog.categories WHERE slug = 'key-making-locksmith' AND deleted_at IS NULL
);

-- ---------------------------------------------------------------------------
-- Move the service off Carpenter
-- ---------------------------------------------------------------------------
UPDATE catalog.services s
SET category_id = c.id,
    updated_at  = NOW()
FROM catalog.categories c
WHERE s.slug = 'key-making'
  AND s.deleted_at IS NULL
  AND c.slug = 'key-making-locksmith'
  AND c.deleted_at IS NULL
  AND s.category_id <> c.id;

-- ---------------------------------------------------------------------------
-- Assert the end state
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  live_cats   INTEGER;
  svc_cat     TEXT;
  sub_count   INTEGER;
BEGIN
  SELECT count(*) INTO live_cats
  FROM catalog.categories WHERE slug = 'key-making-locksmith' AND deleted_at IS NULL;

  IF live_cats <> 1 THEN
    RAISE EXCEPTION '077: expected exactly 1 live key-making-locksmith category, found %', live_cats;
  END IF;

  -- The service only exists where 075 has run. When it does, it must now be under
  -- the new category and must not have lost its bookable sub-services.
  IF EXISTS (SELECT 1 FROM catalog.services WHERE slug = 'key-making' AND deleted_at IS NULL) THEN
    SELECT c.slug INTO svc_cat
    FROM catalog.services s
    JOIN catalog.categories c ON c.id = s.category_id
    WHERE s.slug = 'key-making' AND s.deleted_at IS NULL;

    IF svc_cat <> 'key-making-locksmith' THEN
      RAISE EXCEPTION '077: key-making service is still under "%", expected key-making-locksmith', svc_cat;
    END IF;

    SELECT count(*) INTO sub_count
    FROM catalog.subservices ss
    JOIN catalog.services s ON s.id = ss.service_id
    WHERE s.slug = 'key-making' AND ss.deleted_at IS NULL;

    IF sub_count < 6 THEN
      RAISE EXCEPTION '077: key-making carries only % sub-services, expected at least 6', sub_count;
    END IF;

    -- Carpenter must no longer offer locksmith work.
    IF EXISTS (
      SELECT 1 FROM catalog.services s
      JOIN catalog.categories c ON c.id = s.category_id
      WHERE s.slug = 'key-making' AND c.slug = 'carpenter'
    ) THEN
      RAISE EXCEPTION '077: key-making is still attached to the carpenter category';
    END IF;
  END IF;
END $$;

COMMIT;

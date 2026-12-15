-- 074b_key_making_bootstrap.sql
-- Makes the key-making catalog seedable on a FRESH database.
--
-- The problem this file fixes
-- --------------------------
-- 075_seed_key_making_service.sql seeds the "Key Making" service from the
-- carpenter category:
--
--     FROM catalog.categories c WHERE c.slug = 'carpenter' AND c.deleted_at IS NULL
--
-- No migration in this repository ever creates the carpenter category. The
-- categories of a live installation are created through the admin console, so
-- the category exists there and never existed in the migration chain. On a
-- database that is built from the migrations alone - which is exactly what CI
-- does with an empty PostgreSQL - the INSERT therefore selects zero rows, no
-- service is seeded, and 075's own assertion aborts the whole runner:
--
--     ERROR: 075: key-making service was not seeded - is the carpenter
--            category missing or soft-deleted?
--
-- The runner stops at the first failure, so everything after 075 (077's own
-- category, 078's service content, 096's payout approver identity, ...) was
-- never applied on such a database.
--
-- What this file does
-- -------------------
-- It seeds the END state of the 075 -> 077 pair directly: the
-- "Key Making & Locksmith" category, the "Key Making" service underneath it
-- and the six bookable sub-services. The result is the same catalog a live
-- installation has after 075 and 077 have run, which is the point: a database
-- built from the migrations must not depend on rows that only an admin ever
-- created.
--
-- 075 and 077 stay untouched and keep working:
--   * 075 finds the service and its six sub-services already there, seeds
--     nothing, and its assertion passes.
--   * 077 finds the category already there, re-parents nothing (the service is
--     already on the right category) and its assertions pass.
--
-- The file is numbered 074b on purpose: the runner sorts by filename, and
-- "074b_..." sorts after "074_..." and before "075_...", so the bootstrap
-- lands before the seed it makes possible. A corrective migration numbered
-- after 075 could never run, because the runner aborts at 075.
--
-- Idempotent: every INSERT is guarded on its natural key, so the file is a
-- no-op on a database where 075 and 077 have already run. An applied migration
-- file is never edited in this repository - a new file is added instead - so
-- this one only ever adds.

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
-- Service
-- ---------------------------------------------------------------------------
INSERT INTO catalog.services (category_id, service_name, slug, description, base_price, duration, gender_applicability, status)
SELECT c.id, 'Key Making', 'key-making',
       'Key cutting and duplication for house, vehicle and padlock keys, plus lockout opening - done at your door.',
       199, 1, 'men', 'active'
FROM catalog.categories c
WHERE c.slug = 'key-making-locksmith' AND c.deleted_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM catalog.services s WHERE s.slug = 'key-making'
  );

-- ---------------------------------------------------------------------------
-- Sub-services (the bookable cards)
-- ---------------------------------------------------------------------------
INSERT INTO catalog.subservices (service_id, subservice_name, description, base_price, duration, has_packages, tax_regime, pricing_model_type, status)
SELECT s.id, v.name, v.description, v.base_price, v.duration, false, 'STANDARD_TCS', 'fixed_package', 'active'
FROM catalog.services s
JOIN (VALUES
  ('key-making', 'House Key Cutting',        'Cut a duplicate of a regular house or door key.',        99, 20),
  ('key-making', 'Key Duplication (Set of 3)','Three finished copies of one key.',                     249, 30),
  ('key-making', 'Dumbbell Key Cutting',     'Old-style dumbbell key for grills and padlocks.',       149, 20),
  ('key-making', 'Two-Wheeler Key Making',   'Bike or scooter key matched to the lock.',              349, 40),
  ('key-making', 'Car Ignition Key Making',  'New ignition key cut and fitted for a car.',            799, 60),
  ('key-making', 'Lock Opening (Locked Out)','Emergency opening when the key is lost or jammed.',     299, 30)
) AS v(service_slug, name, description, base_price, duration) ON TRUE
WHERE s.slug = 'key-making' AND s.deleted_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM catalog.subservices ss
    WHERE ss.service_id = s.id AND ss.subservice_name = v.name AND ss.deleted_at IS NULL
  );

-- ---------------------------------------------------------------------------
-- Assert the end state instead of letting a silent no-op pass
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
    RAISE EXCEPTION '074b: expected exactly 1 live key-making-locksmith category, found %', live_cats;
  END IF;

  SELECT c.slug INTO svc_cat
  FROM catalog.services s
  JOIN catalog.categories c ON c.id = s.category_id
  WHERE s.slug = 'key-making' AND s.deleted_at IS NULL;

  IF svc_cat IS DISTINCT FROM 'key-making-locksmith' THEN
    RAISE EXCEPTION '074b: key-making service is under "%", expected key-making-locksmith', svc_cat;
  END IF;

  SELECT count(*) INTO sub_count
  FROM catalog.subservices ss
  JOIN catalog.services s ON s.id = ss.service_id
  WHERE s.slug = 'key-making' AND ss.deleted_at IS NULL;

  IF sub_count < 6 THEN
    RAISE EXCEPTION '074b: key-making carries only % sub-services, expected at least 6', sub_count;
  END IF;
END $$;

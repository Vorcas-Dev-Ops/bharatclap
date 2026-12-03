-- 075_seed_key_making_service.sql
-- Adds a bookable "Key Making" service with its sub-services under the existing
-- Carpenter category (which already owns Door Repair/ Installation -> Lock & Handle
-- work, so locksmith jobs sit next to the lock family instead of opening a new
-- top-level category tile on the home surfaces).
--
-- Idempotent: every INSERT is guarded by a NOT EXISTS on its natural key
-- (services.slug, then service_id + subservice_name), so the file can be re-run
-- safely. subservices.tax_regime is NOT NULL with no default, so STANDARD_TCS is
-- supplied explicitly (matches existing rows); pricing_model_type stays
-- 'fixed_package' like every other row in the catalog today.

-- ---------------------------------------------------------------------------
-- Service
-- ---------------------------------------------------------------------------
INSERT INTO catalog.services (category_id, service_name, slug, description, base_price, duration, gender_applicability, status)
SELECT c.id, 'Key Making', 'key-making',
       'Key cutting and duplication for house, vehicle and padlock keys, plus lockout opening - done at your door.',
       199, 1, 'men', 'active'
FROM catalog.categories c
WHERE c.slug = 'carpenter' AND c.deleted_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM catalog.services s WHERE s.slug = 'key-making' AND s.deleted_at IS NULL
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
-- Fail loudly instead of seeding nothing when the parent category is missing
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM catalog.services s
    WHERE s.slug = 'key-making' AND s.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION '075: key-making service was not seeded - is the carpenter category missing or soft-deleted?';
  END IF;
  IF (SELECT count(*) FROM catalog.subservices ss
        JOIN catalog.services s ON s.id = ss.service_id
       WHERE s.slug = 'key-making' AND ss.deleted_at IS NULL) < 6 THEN
    RAISE EXCEPTION '075: key-making sub-services were not fully seeded';
  END IF;
END $$;

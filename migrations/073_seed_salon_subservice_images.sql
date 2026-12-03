-- 073_seed_salon_subservice_images.sql
-- The salon sub-services seeded by 072 were inserted without an image, so every
-- card in the Men/Women Salon home rows falls back to the shared category
-- illustration (eight identical tiles). This gives each one a real photo and
-- repairs two rows that point at /images/services/spa/*.jpg files which exist
-- nowhere in the repo -- they 404 on the frontend, on the gateway and under
-- /uploads alike.
--
-- Every URL below is already in use elsewhere in catalog.subservices and was
-- confirmed to return HTTP 200 before being written here, so no new host or
-- path is introduced. Massage and beard care have no topical photo in the
-- catalog yet and reuse the nearest existing match.
--
-- Idempotent and non-destructive: only rows whose image is NULL, blank or one of
-- the dead /images/ paths are touched, so a photo uploaded from the admin panel
-- is never overwritten.

UPDATE catalog.subservices ss
SET image = m.image
FROM (VALUES
  -- Haircut & styling (men)
  ('Regular Haircut',         'https://images.pexels.com/photos/15868761/pexels-photo-15868761.jpeg'),
  ('Haircut + Wash',          'https://images.pexels.com/photos/15868761/pexels-photo-15868761.jpeg'),
  ('Kids Haircut',            'https://images.pexels.com/photos/4981475/pexels-photo-4981475.jpeg'),

  -- Beard care (men) -- nearest existing photo is the hair-trim shot
  ('Beard Trim & Style',      'https://images.pexels.com/photos/4981475/pexels-photo-4981475.jpeg'),
  ('Beard Colour',            'https://images.pexels.com/photos/15868761/pexels-photo-15868761.jpeg'),

  -- Facials & skin (women)
  ('Fruit Facial',            'https://images.pexels.com/photos/3997384/pexels-photo-3997384.jpeg'),
  ('Japanese Facial',         'https://images.pexels.com/photos/3997384/pexels-photo-3997384.jpeg'),
  ('Luxury Ayurvedic Facial', 'https://images.pexels.com/photos/3997384/pexels-photo-3997384.jpeg'),

  -- Hair spa & treatment (women)
  ('Hair Spa',                'https://images.pexels.com/photos/15868761/pexels-photo-15868761.jpeg'),
  ('Keratin Treatment',       'https://images.pexels.com/photos/15868761/pexels-photo-15868761.jpeg'),

  -- Waxing (women)
  ('Full Arms Waxing',        'https://images.pexels.com/photos/3993449/pexels-photo-3993449.jpeg'),

  -- Pedicure (women)
  ('Candle Spa Pedicure',     'https://images.pexels.com/photos/3997993/pexels-photo-3997993.jpeg'),

  -- Massage (both salon categories) -- nearest existing photo is the spa shot
  ('Head Massage',            'https://images.pexels.com/photos/6621466/pexels-photo-6621466.jpeg'),
  ('Full Body Massage',       'https://images.pexels.com/photos/6621466/pexels-photo-6621466.jpeg'),
  ('Aroma Oil Massage',       'https://images.pexels.com/photos/6621466/pexels-photo-6621466.jpeg'),
  ('Pain Relief Massage',     'https://images.pexels.com/photos/6621466/pexels-photo-6621466.jpeg'),

  -- Repair: these two already carry an image value, but it points at a missing file
  ('Swedish Massage',         'https://images.pexels.com/photos/6621466/pexels-photo-6621466.jpeg'),
  ('Deep Tissue Massage',     'https://images.pexels.com/photos/6621466/pexels-photo-6621466.jpeg')
) AS m(subservice_name, image)
WHERE ss.subservice_name = m.subservice_name
  AND ss.deleted_at IS NULL
  AND (ss.image IS NULL OR btrim(ss.image) = '' OR ss.image LIKE '/images/%');

-- ---------------------------------------------------------------------------
-- Assertion: the two salon rows surfaced on the home page must now be imaged.
-- Raises if any sub-service under those categories is still blank, so a silent
-- no-op cannot pass as success.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  missing int;
BEGIN
  SELECT count(*) INTO missing
  FROM catalog.subservices ss
  JOIN catalog.services s ON s.id = ss.service_id
  JOIN catalog.categories c ON c.id = s.category_id
  WHERE c.slug IN ('men-salon-massage', 'women-salon-massage')
    AND ss.deleted_at IS NULL
    AND (ss.image IS NULL OR btrim(ss.image) = '');

  IF missing > 0 THEN
    RAISE EXCEPTION '073: % salon sub-services still have no image', missing;
  END IF;

  SELECT count(*) INTO missing
  FROM catalog.subservices
  WHERE deleted_at IS NULL AND image LIKE '/images/%';

  IF missing > 0 THEN
    RAISE EXCEPTION '073: % sub-services still point at a dead /images/ path', missing;
  END IF;
END $$;

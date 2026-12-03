-- 074_pexels_image_transform.sql
-- Every Pexels URL in the catalog was seeded as the bare photo path, with no
-- query string. Pexels then serves the ORIGINAL file: the ones used by the home
-- card rows measure 1.1 MB to 3.8 MB each, so the three featured rows alone ask
-- a customer's browser for tens of megabytes and the cards look empty for
-- seconds at a time -- which is what "sub-service images are not loading" looks
-- like on a phone or a tunnel.
--
-- The same path with the CDN transform parameters returns a resized, compressed
-- copy (w=800 is roughly 60-150 KB), which is still enough for the largest place
-- these photos appear (service detail imagery), so the picture is unchanged in
-- kind and only the delivery size moves.
--
-- Idempotent and non-destructive: only URLs that carry no query string at all
-- are touched, so a re-run is a no-op and any size an admin later pins in the
-- admin panel is left exactly as it was. Local /uploads paths and icons are not
-- part of this migration.

UPDATE catalog.subservices
SET    image = image || '?auto=compress&cs=tinysrgb&w=800'
WHERE  deleted_at IS NULL
  AND  image LIKE 'https://images.pexels.com/%'
  AND  image NOT LIKE '%?%';

UPDATE catalog.services
SET    images = (
           SELECT array_agg(
                      CASE
                          WHEN u LIKE 'https://images.pexels.com/%' AND u NOT LIKE '%?%'
                          THEN u || '?auto=compress&cs=tinysrgb&w=800'
                          ELSE u
                      END
                      ORDER BY ord
                  )
           FROM unnest(images) WITH ORDINALITY AS t(u, ord)
       )
WHERE  EXISTS (
           SELECT 1
           FROM unnest(images) AS u
           WHERE u LIKE 'https://images.pexels.com/%' AND u NOT LIKE '%?%'
       );

-- ---------------------------------------------------------------------------
-- Assertion: no catalog photo may still be a bare Pexels original, and the
-- transform must not have produced a doubled query string. Both raise, so a
-- partially applied run cannot pass as success.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  bare_sub   int;
  bare_svc   int;
  doubled    int;
BEGIN
  SELECT count(*) INTO bare_sub
  FROM catalog.subservices
  WHERE deleted_at IS NULL
    AND image LIKE 'https://images.pexels.com/%'
    AND image NOT LIKE '%?%';

  IF bare_sub > 0 THEN
    RAISE EXCEPTION '074: % sub-service Pexels URLs still have no transform parameters', bare_sub;
  END IF;

  SELECT count(*) INTO bare_svc
  FROM catalog.services, unnest(images) AS u
  WHERE u LIKE 'https://images.pexels.com/%' AND u NOT LIKE '%?%';

  IF bare_svc > 0 THEN
    RAISE EXCEPTION '074: % service Pexels URLs still have no transform parameters', bare_svc;
  END IF;

  SELECT count(*) INTO doubled
  FROM catalog.subservices
  WHERE deleted_at IS NULL
    AND (image LIKE '%?%?%' OR image LIKE '%&w=800&w=%');

  IF doubled > 0 THEN
    RAISE EXCEPTION '074: % Pexels image URLs ended up with a malformed query string', doubled;
  END IF;
END $$;

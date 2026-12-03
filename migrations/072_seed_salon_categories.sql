-- 072_seed_salon_categories.sql
-- Seeds two gendered salon categories with a few bookable services + sub-services
-- so the home "Quick access" / service-card rows have real content:
--   * Men Salon & Massage   -> services marked gender_applicability = 'men'
--   * Women Salon & Massage -> services marked gender_applicability = 'women'
-- Electrician already exists with active services/sub-services and is left untouched.
--
-- Idempotent: every INSERT is guarded by a NOT EXISTS on its natural key, so the
-- file can be re-run safely. subservices.tax_regime is NOT NULL with no default,
-- so STANDARD_TCS is supplied explicitly (matches existing rows).

-- ---------------------------------------------------------------------------
-- Categories
-- ---------------------------------------------------------------------------
INSERT INTO catalog.categories (name, slug, description, icon, image, status)
SELECT 'Men Salon & Massage', 'men-salon-massage',
       'Grooming, haircuts, beard care and massage for men, booked at home.',
       '/uploads/categories/salon-eb34ed24-5560-4166-a4be-4c1bff04de5c.webp',
       '/uploads/categories/salon-eb34ed24-5560-4166-a4be-4c1bff04de5c.webp',
       'active'
WHERE NOT EXISTS (
  SELECT 1 FROM catalog.categories WHERE slug = 'men-salon-massage' AND deleted_at IS NULL
);

INSERT INTO catalog.categories (name, slug, description, icon, image, status)
SELECT 'Women Salon & Massage', 'women-salon-massage',
       'Facials, hair spa, waxing and massage for women, booked at home.',
       '/uploads/categories/salon-eb34ed24-5560-4166-a4be-4c1bff04de5c.webp',
       '/uploads/categories/salon-eb34ed24-5560-4166-a4be-4c1bff04de5c.webp',
       'active'
WHERE NOT EXISTS (
  SELECT 1 FROM catalog.categories WHERE slug = 'women-salon-massage' AND deleted_at IS NULL
);

-- ---------------------------------------------------------------------------
-- Services (gender_applicability drives the men-only / women-only rule)
-- ---------------------------------------------------------------------------
INSERT INTO catalog.services (category_id, service_name, slug, description, base_price, duration, gender_applicability, status)
SELECT c.id, v.service_name, v.slug, v.description, v.base_price, v.duration, 'men', 'active'
FROM catalog.categories c
JOIN (VALUES
  ('Haircut & Styling',     'men-haircut-styling', 'Professional haircut and styling at home.', 249, 1),
  ('Beard Grooming',        'men-beard-grooming',  'Beard trim, styling and colour for men.',     149, 1),
  ('Head & Body Massage',   'men-massage',         'Relaxing head and body massage for men.',     299, 1)
) AS v(service_name, slug, description, base_price, duration) ON TRUE
WHERE c.slug = 'men-salon-massage' AND c.deleted_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM catalog.services s WHERE s.slug = v.slug AND s.deleted_at IS NULL);

INSERT INTO catalog.services (category_id, service_name, slug, description, base_price, duration, gender_applicability, status)
SELECT c.id, v.service_name, v.slug, v.description, v.base_price, v.duration, 'women', 'active'
FROM catalog.categories c
JOIN (VALUES
  ('Facial & Skin Care',    'women-facial',          'Facials and skin care for women.',            599, 1),
  ('Hair Spa & Treatment',  'women-hair-spa',        'Nourishing hair spa and treatments.',          499, 1),
  ('Waxing & Pedicure',     'women-waxing-pedicure', 'Waxing, pedicure and relaxation for women.',   249, 1)
) AS v(service_name, slug, description, base_price, duration) ON TRUE
WHERE c.slug = 'women-salon-massage' AND c.deleted_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM catalog.services s WHERE s.slug = v.slug AND s.deleted_at IS NULL);

-- ---------------------------------------------------------------------------
-- Sub-services (the bookable cards shown on the home rows)
-- ---------------------------------------------------------------------------
INSERT INTO catalog.subservices (service_id, subservice_name, description, base_price, duration, has_packages, tax_regime, pricing_model_type, status)
SELECT s.id, v.name, v.description, v.base_price, v.duration, false, 'STANDARD_TCS', 'fixed_package', 'active'
FROM catalog.services s
JOIN (VALUES
  ('men-haircut-styling', 'Regular Haircut',   'Clipper or scissors haircut with finish.', 249, 30),
  ('men-haircut-styling', 'Haircut + Wash',    'Haircut with shampoo wash and styling.',   349, 45),
  ('men-haircut-styling', 'Kids Haircut',      'Gentle haircut for children under 12.',    199, 25),
  ('men-beard-grooming',  'Beard Trim & Style','Shape, trim and edge the beard.',          149, 20),
  ('men-beard-grooming',  'Beard Colour',      'Beard colouring with grey coverage.',      299, 30),
  ('men-massage',         'Head Massage',      'Stress-relieving head and scalp massage.', 299, 30),
  ('men-massage',         'Full Body Massage', 'Deep-tissue full body massage.',           699, 60),
  ('men-massage',         'Aroma Oil Massage', 'Relaxing full body aroma oil massage.',    899, 75)
) AS v(service_slug, name, description, base_price, duration) ON TRUE
WHERE s.slug = v.service_slug AND s.deleted_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM catalog.subservices ss WHERE ss.service_id = s.id AND ss.subservice_name = v.name AND ss.deleted_at IS NULL);

INSERT INTO catalog.subservices (service_id, subservice_name, description, base_price, duration, has_packages, tax_regime, pricing_model_type, status)
SELECT s.id, v.name, v.description, v.base_price, v.duration, false, 'STANDARD_TCS', 'fixed_package', 'active'
FROM catalog.services s
JOIN (VALUES
  ('women-facial',          'Luxury Ayurvedic Facial', 'Herbal ayurvedic facial for glowing skin.', 799, 60),
  ('women-facial',          'Japanese Facial',         'Deep-cleansing Japanese ritual facial.',     999, 70),
  ('women-facial',          'Fruit Facial',            'Vitamin-rich fruit facial.',                 599, 45),
  ('women-hair-spa',        'Hair Spa',                'Conditioning hair spa with head massage.',   499, 45),
  ('women-hair-spa',        'Keratin Treatment',       'Smoothing keratin treatment for frizz.',    1999, 90),
  ('women-waxing-pedicure', 'Full Arms Waxing',        'Smooth full-arm waxing.',                    249, 30),
  ('women-waxing-pedicure', 'Candle Spa Pedicure',     'Luxurious candle spa pedicure.',             549, 50),
  ('women-waxing-pedicure', 'Pain Relief Massage',     'Targeted massage for body aches.',           699, 60)
) AS v(service_slug, name, description, base_price, duration) ON TRUE
WHERE s.slug = v.service_slug AND s.deleted_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM catalog.subservices ss WHERE ss.service_id = s.id AND ss.subservice_name = v.name AND ss.deleted_at IS NULL);

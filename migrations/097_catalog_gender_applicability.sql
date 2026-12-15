-- Expand the existing applicability domain without changing any service values.
-- Category defaults are explicit UUID-keyed entries in catalog.platform_settings.
ALTER TABLE catalog.services
  DROP CONSTRAINT services_gender_applicability_check;

ALTER TABLE catalog.services
  ADD CONSTRAINT services_gender_applicability_check
  CHECK (gender_applicability IN ('men', 'women', 'unisex'));

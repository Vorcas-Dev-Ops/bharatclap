// Canonical entity accessors for admin UI.
//
// Every API row carries up to three ids — `id` (canonical UUID), `_id`
// (alias emitted by the mappers) and `legacy_mongo_id` (fallback for
// shipped clients) — and a few entities have drifted between a snake_case
// canonical name column and generic `name`/`title` aliases. All admin
// components should read ids/names through these helpers instead of
// hand-rolling `x.id || x._id` chains (see docs/admin-id-naming-audit.md).

/** Canonical id for any catalog/user/booking row: UUID `id`, then `_id`. */
export const entityId = (entity: any): string =>
  String(entity?.id ?? entity?._id ?? '');

/** Display name for a category row (`name`, legacy `category_name`). */
export const categoryName = (entity: any): string =>
  entity?.name || entity?.category_name || '';

/** Display name for a service row (`service_name`, alias `name`). */
export const serviceName = (entity: any): string =>
  entity?.service_name || entity?.name || '';

/** Display name for a subservice row (`subservice_name`, alias `name`). */
export const subServiceName = (entity: any): string =>
  entity?.subservice_name || entity?.name || '';

/** Display name for an accessory row (column `name`, surfaced as `title`). */
export const accessoryName = (entity: any): string =>
  entity?.title || entity?.name || '';

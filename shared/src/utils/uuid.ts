/**
 * UUID-first identifier resolution.
 *
 * PostgreSQL is the only datastore. Every row is keyed by a UUID, and a legacy
 * MongoDB ObjectId string is only ever a *fallback* lookup value while old
 * clients still hold one (`legacy_mongo_id`).
 *
 * The old pattern cast the column instead of the parameter:
 *
 *   WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1
 *
 * `id::text` cannot use the primary key index and forces a sequential scan on
 * every lookup. The supported form casts the *parameter* through the immutable
 * `public.try_uuid()` helper (migration 054), which returns NULL instead of
 * raising when the input is not a UUID:
 *
 *   WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1)
 *
 * Both sides stay plain equality comparisons, so the pk and the
 * `ux_*_legacy` unique index are both usable.
 */

export const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True when the value is a canonical UUID string. */
export const isUuid = (value: unknown): value is string =>
  typeof value === 'string' && UUID_PATTERN.test(value.trim());

/** Normalised UUID string, or null when the value is not a UUID. */
export const tryUuid = (value: unknown): string | null =>
  isUuid(value) ? value.trim().toLowerCase() : null;

/**
 * SQL predicate for an id lookup that still accepts a legacy ObjectId.
 * Bind the raw identifier once; `try_uuid()` yields NULL for a legacy value.
 */
export const uuidFirstIdLookup = (
  idColumn: string,
  param: string,
  legacyColumn: string = 'legacy_mongo_id'
): string => `(${idColumn} = public.try_uuid(${param}) OR ${legacyColumn} = ${param})`;

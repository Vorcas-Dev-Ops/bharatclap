/**
 * Canonical address-coordinate resolver, shared by every service that needs to
 * turn a booking address into a dispatch point.
 *
 * ── Why this module exists ──────────────────────────────────────────────────
 * `auth.addresses` stores the coordinates as two scalar columns
 * (`latitude`, `longitude`). The address payload that travels over the
 * internal `/api/address/batch` endpoint therefore carries them as scalars
 * and carries NO GeoJSON object.
 *
 * Three different places used to read that payload, each with its own idea of
 * where the coordinates live:
 *
 *   * dispatchController (P1 and P2) read only `location.coordinates` /
 *     `coordinates.coordinates`. Those shapes never exist on the address
 *     payload, so the lookup ALWAYS failed and the dispatch silently fell
 *     back to a hard-coded city centre.
 *   * adminAssignmentController and scopeChangeController each carried their
 *     own private copy of a correct resolver.
 *
 * This module is the single implementation. It is deliberately PURE — no
 * database, no clock, no environment.
 *
 * ── The safety rule ─────────────────────────────────────────────────────────
 * A dispatch point that cannot be resolved MUST NOT be guessed. Returning a
 * hard-coded fallback silently dispatches a job to partners who are nowhere
 * near the customer, so this resolver reports a failure instead of inventing
 * coordinates.
 */

/** The error code the dispatch endpoints return for an unresolvable address. */
export const DISPATCH_ADDRESS_COORDS_INVALID = 'DISPATCH_ADDRESS_COORDS_INVALID';

/** The error code used when the address itself is absent from the payload. */
export const DISPATCH_ADDRESS_COORDS_MISSING = 'DISPATCH_ADDRESS_COORDS_MISSING';

export interface ResolvedAddressCoordinates {
  ok: true;
  latitude: number;
  longitude: number;
}

export interface AddressCoordinatesFailure {
  ok: false;
  code: string;
  message: string;
}

export type AddressCoordinatesResult =
  | ResolvedAddressCoordinates
  | AddressCoordinatesFailure;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Coerce to a finite number, or null when the value is not a usable number. */
function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** A latitude must be within -90..90. */
const isValidLatitude = (value: number): boolean => value >= -90 && value <= 90;

/** A longitude must be within -180..180. */
const isValidLongitude = (value: number): boolean => value >= -180 && value <= 180;

/**
 * (0, 0) is "null island" — it is what a missing coordinate degrades into
 * once it has been coerced to a number, so it is never a real dispatch point.
 */
const isNullIsland = (latitude: number, longitude: number): boolean =>
  latitude === 0 && longitude === 0;

/** Validate a candidate pair. Returns null when the pair is unusable. */
function validatePair(
  latitude: number | null,
  longitude: number | null
): { latitude: number; longitude: number } | null {
  if (latitude === null || longitude === null) return null;
  if (!isValidLatitude(latitude)) return null;
  if (!isValidLongitude(longitude)) return null;
  if (isNullIsland(latitude, longitude)) return null;
  return { latitude, longitude };
}

/**
 * Read a GeoJSON-style coordinate container.
 *
 * Accepts:
 *   * `[longitude, latitude]` — the GeoJSON order
 *   * `{ lat, lng }` / `{ latitude, longitude }` — the object order
 */
function readCoordinatePair(source: unknown): { latitude: number; longitude: number } | null {
  if (Array.isArray(source)) {
    if (source.length < 2) return null;
    const longitude = toFiniteNumber(source[0]);
    const latitude = toFiniteNumber(source[1]);
    return validatePair(latitude, longitude);
  }

  if (isPlainObject(source)) {
    const latitude = toFiniteNumber(source.latitude ?? source.lat);
    const longitude = toFiniteNumber(source.longitude ?? source.lng ?? source.lon);
    return validatePair(latitude, longitude);
  }

  return null;
}

/**
 * The ordered list of shapes a coordinate pair may live in.
 *
 * The scalar columns come FIRST because that is where the real data is
 * (`auth.addresses.latitude` / `.longitude`). The GeoJSON shapes are only
 * consulted when the scalars are absent or unusable, so a payload that
 * carries both never has the lossy shape win.
 */
function candidateSources(address: Record<string, unknown>): unknown[] {
  const sources: unknown[] = [];

  const scalar = readCoordinatePair({
    latitude: address.latitude,
    longitude: address.longitude,
  });
  if (scalar) sources.push(scalar);

  const location = address.location;
  if (isPlainObject(location)) {
    if (location.coordinates !== undefined) {
      // The GeoJSON container: `{ type: 'Point', coordinates: [lng, lat] }`.
      sources.push(location.coordinates);
    } else {
      // A bare point: `{ lat, lng }` / `{ latitude, longitude }`.
      sources.push(location);
    }
  }

  const coordinates = address.coordinates;
  if (isPlainObject(coordinates) && coordinates.coordinates !== undefined) {
    sources.push(coordinates.coordinates);
  } else if (coordinates !== undefined) {
    sources.push(coordinates);
  }

  return sources;
}

/**
 * Resolve the dispatch coordinates of an address.
 *
 * @param address The address payload as returned by the auth service.
 * @returns `{ ok: true, latitude, longitude }` when the address carries a
 *          usable coordinate pair, otherwise `{ ok: false, code, message }`.
 */
export function resolveAddressCoordinates(address: unknown): AddressCoordinatesResult {
  if (!isPlainObject(address)) {
    return {
      ok: false,
      code: DISPATCH_ADDRESS_COORDS_MISSING,
      message: 'Booking address is missing, so the dispatch point cannot be resolved.',
    };
  }

  for (const source of candidateSources(address)) {
    const pair = readCoordinatePair(source);
    if (pair) {
      return { ok: true, latitude: pair.latitude, longitude: pair.longitude };
    }
  }

  const hasAnyCoordinateField =
    address.latitude !== undefined ||
    address.longitude !== undefined ||
    address.location !== undefined ||
    address.coordinates !== undefined;

  return {
    ok: false,
    code: hasAnyCoordinateField
      ? DISPATCH_ADDRESS_COORDS_INVALID
      : DISPATCH_ADDRESS_COORDS_MISSING,
    message: hasAnyCoordinateField
      ? 'Booking address coordinates are missing, out of range, or the (0, 0) null island.'
      : 'Booking address carries no coordinates, so the dispatch point cannot be resolved.',
  };
}

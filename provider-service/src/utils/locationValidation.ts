/**
 * Shared location-validation logic used by both the REST endpoint
 * (locationController.ts) and the Socket.IO handler (locationGateway.ts).
 *
 * A single function guarantees that every entry point applies the same
 * coordinate-range and accuracy checks, so a fix that the REST path rejects
 * is also rejected over the socket — and vice versa.
 */
import { LOCATION_CONFIG } from '../config/locationConfig';

export interface ValidatedLocation {
  lat: number | null;
  lng: number | null;
  accuracy?: number;
  speed?: number;
  heading?: number;
  ageMs?: number;
  gps?: string;
  /**
   * The client's own "this is a heartbeat" flag, passed through for logging
   * and metrics only. It is deliberately NOT used to decide `heartbeatOnly`:
   * a client must not be able to suppress a position write by claiming to be
   * a heartbeat. The server derives that from the payload itself.
   */
  heartbeat?: boolean;
  /** True when the payload carried no usable coordinates (gps: weak | off). */
  heartbeatOnly: boolean;
}

export interface LocationValidationError {
  code: string;
  message: string;
}

/**
 * GPS states that are allowed to arrive WITHOUT coordinates.
 *
 *   - `weak` — a fix exists but is too coarse to trust for positioning.
 *   - `off`  — the device could not produce a fix at all.
 *
 * Both still refresh liveness, so the server can tell a live-but-blind
 * partner apart from a silently dead one. Neither may move the map marker.
 */
const HEARTBEAT_GPS_STATES = ['weak', 'off'];

/**
 * Validate and normalise a location update from any transport.
 *
 * Returns `{ ok: true, data }` on success, `{ ok: false, error }` on failure.
 * The caller decides how to surface the error (HTTP 400 vs socket ack).
 */
export function validateLocationUpdate(body: {
  lat?: unknown;
  lng?: unknown;
  latitude?: unknown;   // PATCH /live-location alias
  longitude?: unknown;   // PATCH /live-location alias
  accuracy?: unknown;
  speed?: unknown;
  heading?: unknown;
  ageMs?: unknown;
  gps?: unknown;
  heartbeat?: unknown;   // client flag; informational only
}): { ok: true; data: ValidatedLocation } | { ok: false; error: LocationValidationError } {
  const rawLat = body.lat ?? body.latitude;
  const rawLng = body.lng ?? body.longitude;

  const gps = typeof body.gps === 'string' ? body.gps.toLowerCase() : undefined;
  const heartbeat = typeof body.heartbeat === 'boolean' ? body.heartbeat : undefined;
  const hasCoords =
    rawLat !== undefined && rawLng !== undefined &&
    !isNaN(Number(rawLat)) && !isNaN(Number(rawLng));

  // ── Heartbeat-only payload ────────────────────────────────────────────
  // A `gps: weak | off` heartbeat is allowed to carry no coordinates. It
  // proves the device is alive without asserting a position, so it must not
  // be rejected as INVALID_COORDINATES.
  if (!hasCoords) {
    if (gps && HEARTBEAT_GPS_STATES.includes(gps)) {
      return {
        ok: true,
        data: {
          lat: null,
          lng: null,
          accuracy: body.accuracy !== undefined ? Number(body.accuracy) : undefined,
          speed: body.speed !== undefined ? Number(body.speed) : undefined,
          heading: body.heading !== undefined ? Number(body.heading) : undefined,
          ageMs: body.ageMs !== undefined ? Number(body.ageMs) : undefined,
          gps,
          heartbeat,
          heartbeatOnly: true,
        },
      };
    }
    return { ok: false, error: { code: 'INVALID_COORDINATES', message: 'Valid latitude and longitude are required' } };
  }

  const lat = Number(rawLat);
  const lng = Number(rawLng);

  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return {
      ok: false,
      error: {
        code: 'COORDINATE_OUT_OF_RANGE',
        message: 'Latitude must be between -90 and 90, Longitude between -180 and 180',
      },
    };
  }

  const accuracy = body.accuracy !== undefined ? Number(body.accuracy) : undefined;

  if (accuracy !== undefined && accuracy > LOCATION_CONFIG.LOCATION_ACCURACY_THRESHOLD) {
    return {
      ok: false,
      error: {
        code: 'ACCURACY_EXCEEDS_THRESHOLD',
        message: `Location accuracy ${accuracy}m exceeds threshold ${LOCATION_CONFIG.LOCATION_ACCURACY_THRESHOLD}m`,
      },
    };
  }

  return {
    ok: true,
    data: {
      lat,
      lng,
      accuracy,
      speed: body.speed !== undefined ? Number(body.speed) : undefined,
      heading: body.heading !== undefined ? Number(body.heading) : undefined,
      ageMs: body.ageMs !== undefined ? Number(body.ageMs) : undefined,
      gps,
      heartbeat,
      heartbeatOnly: false,
    },
  };
}

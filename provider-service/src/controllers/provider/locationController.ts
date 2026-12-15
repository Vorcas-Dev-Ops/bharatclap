import { Request, Response } from 'express';
import { AuthRequest } from '../../middleware/authMiddleware';
import { getDb } from '../../config/db';
import { ProviderRepository } from '../../repositories/providerRepository';
import {
  emitProviderLocationChanged,
} from '../../services/socketService';
import { getUsersBatch } from '../../utils/internalApi';
import { validateLocationUpdate } from '../../utils/locationValidation';
import { checkRateLimit, shouldWriteHistory, checkAgeOk } from '../../utils/locationRateLimiter';

// ── The PostGIS live-location column ─────────────────────────────────────
//
// `provider.providers.live_location` is created by migration 056. The probe
// lets the admin map degrade to "no position reported" instead of failing
// with a 500 when the column has not been created yet. The result is cached
// for the lifetime of the process.
let liveLocationColumnPresent: boolean | null = null;

const hasLiveLocationColumn = async (db: any): Promise<boolean> => {
  if (liveLocationColumnPresent !== null) return liveLocationColumnPresent;
  try {
    const res = await db.query(
      `SELECT 1
         FROM information_schema.columns
        WHERE table_schema = 'provider'
          AND table_name = 'providers'
          AND column_name = 'live_location'
        LIMIT 1`
    );
    liveLocationColumnPresent = res.rows.length > 0;
  } catch (_) {
    liveLocationColumnPresent = false;
  }
  return liveLocationColumnPresent;
};

// ── On-job context for the admin map ──────────────────────────────────────
//
// A coordinate on a map answers "where". The operator also needs "doing what"
// and "whereabouts": the booking they are working, the service that booking
// is for, and the area they cover. All three come from the database — none of
// them is invented by the API.
//
// `booking.bookings.provider_id` holds the PARTNER'S USER id (auth.users.id),
// NOT provider.providers.id. That is confirmed by the FK on
// booking.booking_previous_providers (→ auth.users) and by the data itself.
// Joining on providers.user_id is therefore correct; joining on providers.id
// would silently match nothing.
const ONGOING_BOOKING_STATUSES = [
  'assigned',
  'provider_accepted',
  'accepted',
  'confirmed',
  'ready_confirmed',
  'on_the_way',
  'arrived',
  'reached',
  'otp_verified',
  'in_progress',
  'delayed',
];

interface OngoingBooking {
  bookingId: string;
  serviceName: string | null;
  etaMinutes: number | null;
}

const loadOngoingBookings = async (
  db: any,
  userIds: string[]
): Promise<Map<string, OngoingBooking>> => {
  const map = new Map<string, OngoingBooking>();
  if (userIds.length === 0) return map;
  try {
    const res = await db.query(
      `SELECT b.provider_id, b.booking_id, b.estimated_arrival_time, b.estimated_travel_minutes,
              ss.subservice_name, s.service_name
         FROM booking.bookings b
         LEFT JOIN catalog.subservices ss ON ss.id = b.subservice_id
         LEFT JOIN catalog.services s ON s.id = ss.service_id
        WHERE b.provider_id = ANY($1::uuid[])
          AND b.deleted_at IS NULL
          AND b.status = ANY($2::varchar[])
        ORDER BY b.updated_at DESC`,
      [userIds, ONGOING_BOOKING_STATUSES]
    );
    for (const row of res.rows) {
      const key = String(row.provider_id);
      // Rows arrive newest-first, so the first one wins for a partner.
      if (map.has(key)) continue;
      const etaMinutes =
        row.estimated_travel_minutes != null
          ? Number(row.estimated_travel_minutes)
          : row.estimated_arrival_time
            ? Math.max(
                0,
                Math.round((new Date(row.estimated_arrival_time).getTime() - Date.now()) / 60000)
              )
            : null;
      map.set(key, {
        bookingId: String(row.booking_id),
        serviceName: row.service_name || row.subservice_name || null,
        etaMinutes: Number.isFinite(etaMinutes as number) ? etaMinutes : null,
      });
    }
  } catch (err: any) {
    console.warn('[getLiveProvidersAdmin] booking enrichment failed:', err?.message || err);
  }
  return map;
};

/** The service a partner is registered for — used when they have no live job. */
const loadRegisteredServices = async (
  db: any,
  providerIds: string[]
): Promise<Map<string, string>> => {
  const map = new Map<string, string>();
  if (providerIds.length === 0) return map;
  try {
    const res = await db.query(
      `SELECT DISTINCT ON (ps.provider_id)
              ps.provider_id,
              COALESCE(s.service_name, ss.subservice_name) AS service_name
         FROM provider.provider_services ps
         JOIN provider.provider_service_subservices pss ON pss.provider_service_id = ps.id
         JOIN catalog.subservices ss ON ss.id = pss.subservice_id
         JOIN catalog.services s ON s.id = ss.service_id
        WHERE ps.provider_id = ANY($1::uuid[])
          AND ps.is_active = TRUE
          AND ss.deleted_at IS NULL
          AND s.deleted_at IS NULL
        ORDER BY ps.provider_id, ps.is_featured DESC NULLS LAST, service_name`,
      [providerIds]
    );
    for (const row of res.rows) {
      if (row.service_name) map.set(String(row.provider_id), String(row.service_name));
    }
  } catch (err: any) {
    console.warn('[getLiveProvidersAdmin] service enrichment failed:', err?.message || err);
  }
  return map;
};

/** The area a partner works in — their registered work locations. */
const loadWorkAreas = async (
  db: any,
  providerIds: string[]
): Promise<Map<string, string>> => {
  const map = new Map<string, string>();
  if (providerIds.length === 0) return map;
  try {
    const res = await db.query(
      `SELECT DISTINCT ON (provider_id) provider_id, name
         FROM provider.provider_locations
        WHERE provider_id = ANY($1::uuid[])
          AND status = 'active'
          AND name IS NOT NULL
        ORDER BY provider_id, created_at`,
      [providerIds]
    );
    for (const row of res.rows) {
      if (row.name) map.set(String(row.provider_id), String(row.name));
    }
  } catch (err: any) {
    console.warn('[getLiveProvidersAdmin] area enrichment failed:', err?.message || err);
  }
  return map;
};

// @desc    Update provider live location (HTTP)
// @route   POST /api/providers/location/update
// @access  Private/Provider
export const updateProviderLocationHttp = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const { heading, speed, booking_id } = req.body;

    const userIdStr = String(req.user?.id || req.user?._id);
    const provider = await ProviderRepository.findByUserId(userIdStr);
    if (!provider) {
      res.status(404).json({ message: 'Provider profile not found' });
      return;
    }

    // Reject offline / blocked / suspended providers — location updates must
    // never sneak a provider back to online.
    if (provider.availability_status === 'offline') {
      res.status(403).json({ message: 'Provider is offline' });
      return;
    }
    if (provider.status === 'blocked' || provider.status === 'suspended') {
      res.status(403).json({ message: 'Provider account is not active' });
      return;
    }

    // Shared rate limit (same pool as the socket handler, per provider).
    if (!checkRateLimit(provider.id)) {
      res.status(429).json({ message: 'Location updates too frequent' });
      return;
    }

    // Shared validation — same function the socket handler uses.
    const validation = validateLocationUpdate(req.body);
    if (!validation.ok) {
      const httpCode = validation.error.code === 'ACCURACY_EXCEEDS_THRESHOLD' ? 200 : 400;
      res.status(httpCode).json({ message: validation.error.message });
      return;
    }
    const { lat: numericLat, lng: numericLng, accuracy, ageMs, heartbeatOnly, gps } = validation.data;

    const timestamp = new Date();
    const currentStatus: 'idle' | 'on_job' | 'offline' = provider.is_busy ? 'on_job' : 'idle';

    // ── Heartbeat-only (gps: weak | off) ─────────────────────────────────
    // The device is alive but cannot position itself. Refresh liveness only —
    // never move the marker, never write history, never clear the stale flag.
    if (heartbeatOnly) {
      await db.query(
        `UPDATE provider.providers
         SET last_active_at = NOW(), updated_at = NOW()
         WHERE id = $1`,
        [provider.id]
      );
      res.json({ message: 'Heartbeat recorded', heartbeat: true, gps });
      return;
    }

    // Reject stale GPS fixes (age > 10 s).
    if (!checkAgeOk(ageMs)) {
      res.status(400).json({ message: 'GPS fix is too old' });
      return;
    }

    // Update location in PostGIS.
    // NOTE: is_online is NOT touched here — only the availability API manages it.
    // tracking_stale IS cleared: a real fix proves the partner can see itself.
    await ProviderRepository.updateLocation(provider.id, numericLat as number, numericLng as number);
    await db.query(
      `UPDATE provider.providers
       SET updated_at = NOW(),
           last_active_at = NOW(),
           tracking_stale = FALSE,
           tracking_stale_since = NULL,
           tracking_stale_reason = NULL
       WHERE id = $1`,
      [provider.id]
    );

    // History (throttled — shared with socket, at most 1 row per minute).
    if (shouldWriteHistory(provider.id)) {
      try {
        await db.query(
          `INSERT INTO provider.provider_location_history (
             provider_id, latitude, longitude, location, recorded_at
           ) VALUES (
             $1, $2, $3, ST_SetSRID(ST_MakePoint($4, $2), 4326)::geography, NOW()
           )`,
          [provider.id, numericLat, numericLng, numericLng]
        );
      } catch (historyErr: any) {
        console.warn('[updateProviderLocationHttp] location history insert failed:', historyErr?.message || historyErr);
      }
    }

    emitProviderLocationChanged({
      provider_id: provider.id,
      name: (req.user as any)?.name || 'Provider',
      coordinates: [numericLng as number, numericLat as number],
      heading: heading !== undefined ? Number(heading) : undefined,
      speed: speed !== undefined ? Number(speed) : 0,
      accuracy: accuracy !== undefined ? Number(accuracy) : undefined,
      currentStatus,
      lastUpdatedAt: timestamp,
      booking_id,
    });

    res.json({ message: 'Live location updated successfully', location: [numericLng, numericLat] });
  } catch (error: any) {
    console.error('[updateProviderLocationHttp] error:', error);
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get all providers for live tracking with distinct coordinates (Admin)
// @route   GET /api/providers/admin/live-providers
// @access  Private/Admin
export const getLiveProvidersAdmin = async (req: Request, res: Response): Promise<void> => {
  try {
    const db = getDb();

    // The REAL position is read from the PostGIS `live_location` column
    // (migration 056). A partner without a GPS fix is reported as
    // `coordinates: null` — a position is NEVER fabricated.
    const hasGeo = await hasLiveLocationColumn(db);
    if (!hasGeo) {
      console.warn(
        '[getLiveProvidersAdmin] provider.providers.live_location is missing (migration 056 not applied) — no positions are reported.'
      );
    }

    const provRes = await db.query(
      hasGeo
        ? `SELECT p.id, p.user_id, p.provider_code, p.availability_status, p.is_busy, p.is_online,
                  p.tracking_stale, p.tracking_stale_since, p.tracking_stale_reason,
                  p.last_active_at,
                  ST_Y(p.live_location::geometry) AS latitude,
                  ST_X(p.live_location::geometry) AS longitude,
                  p.live_location_updated_at,
                  p.updated_at
           FROM provider.providers p
           WHERE p.deleted_at IS NULL`
        : `SELECT p.id, p.user_id, p.provider_code, p.availability_status, p.is_busy, p.is_online,
                  p.tracking_stale, p.tracking_stale_since, p.tracking_stale_reason,
                  p.last_active_at,
                  NULL::float AS latitude,
                  NULL::float AS longitude,
                  NULL::timestamptz AS live_location_updated_at,
                  p.updated_at
           FROM provider.providers p
           WHERE p.deleted_at IS NULL`
    );

    const allProviders = provRes.rows;
    if (allProviders.length === 0) {
      res.json([]);
      return;
    }

    const userIds = allProviders.map((p) => String(p.user_id)).filter(Boolean);
    const users = userIds.length > 0 ? await getUsersBatch(userIds) : [];
    const userMap = new Map<string, any>(users.map((u: any) => [String(u.id || u._id), u]));

    // On-job context. Each of these is best-effort: a missing booking, an
    // unregistered service or no work area must degrade to "unknown", never to
    // a 500 that would take the whole map down.
    const providerIds = allProviders.map((p) => String(p.id));
    const [ongoingBookings, registeredServices, workAreas] = await Promise.all([
      loadOngoingBookings(db, userIds),
      loadRegisteredServices(db, providerIds),
      loadWorkAreas(db, providerIds),
    ]);

    const result = allProviders.map((provider) => {
      const user = userMap.get(String(provider.user_id));
      const currentStatus: 'idle' | 'on_job' | 'offline' =
        provider.availability_status === 'offline' ? 'offline' : (provider.is_busy ? 'on_job' : 'idle');

      const hasFix =
        provider.latitude !== null &&
        provider.longitude !== null &&
        provider.latitude !== undefined &&
        provider.longitude !== undefined &&
        Number.isFinite(Number(provider.latitude)) &&
        Number.isFinite(Number(provider.longitude));

      return {
        _id: provider.id,
        provider_id: provider.id,
        // The REAL position, or null when the partner has no GPS fix.
        coordinates: hasFix
          ? ([Number(provider.longitude), Number(provider.latitude)] as [number, number])
          : null,
        hasLocation: hasFix,
        // The heading / speed / accuracy of the last fix are not stored, so
        // they are reported as unknown rather than invented.
        heading: null,
        speed: null,
        accuracy: null,
        isOnline: provider.availability_status !== 'offline',
        currentStatus,
        // The heartbeat timestamp. A partner can be alive and heartbeating with
        // no satellite fix — that is the difference between 'no_gps' and
        // 'silent', and the operator needs both ages.
        lastActiveAt: provider.last_active_at ?? null,
        providerCode: provider.provider_code ?? null,
        // A busy partner whose GPS has gone dark. The job is STILL assigned —
        // this only tells the operator the partner cannot be located right now.
        trackingStale: provider.tracking_stale === true,
        trackingStaleSince: provider.tracking_stale_since ?? null,
        // 'silent' (app gone) vs 'no_gps' (app alive, no satellite fix) — the
        // operator response differs, so the map must not flatten them.
        trackingStaleReason: provider.tracking_stale_reason ?? null,
        lastUpdatedAt: provider.live_location_updated_at ?? provider.updated_at,
        name: user?.name || `Provider ${provider.provider_code || provider.id.slice(-6)}`,
        phone: user?.phone || '',
        // The booking this partner is working right now (null when they are
        // not on a job) and the service it is for.
        activeBooking: ongoingBookings.get(String(provider.user_id)) ?? null,
        // The service the partner is registered for — used when they have no
        // live booking to name one.
        serviceName:
          ongoingBookings.get(String(provider.user_id))?.serviceName ??
          registeredServices.get(String(provider.id)) ??
          null,
        // The area they cover.
        areaName: workAreas.get(String(provider.id)) ?? null,
      };
    });

    res.json(result);
  } catch (error: any) {
    console.error('[getLiveProvidersAdmin] error:', error);
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get nearest online providers sorted by distance (Admin)
// @route   GET /api/providers/admin/nearest-providers
// @access  Private/Admin
export const getNearestProvidersAdmin = async (req: Request, res: Response): Promise<void> => {
  try {
    const { lat, lng, radius, subserviceId } = req.query;

    if (!lat || !lng) {
      res.status(400).json({ message: 'lat and lng parameters are required' });
      return;
    }

    const searchLat = Number(lat);
    const searchLng = Number(lng);
    const searchRadius = radius ? Number(radius) : 10000;

    const candidates = await ProviderRepository.findNearby({
      latitude: searchLat,
      longitude: searchLng,
      radiusMeters: searchRadius,
      subserviceId: subserviceId ? String(subserviceId) : undefined,
      onlyAvailable: false
    });

    const userIds = candidates.map(p => p.user_id);
    const users = await getUsersBatch(userIds);
    const userMap = new Map<string, any>(users.map((u: any) => [String(u.id || u._id), u]));

    const result = candidates.map((n) => {
      const user = userMap.get(n.user_id);
      return {
        _id: n.id,
        provider_id: n.id,
        coordinates: [n.live_location?.longitude || searchLng, n.live_location?.latitude || searchLat],
        distance: n.distance_meters,
        isOnline: n.is_online,
        currentStatus: n.is_busy ? 'on_job' : (n.is_online ? 'idle' : 'offline'),
        lastUpdatedAt: n.updated_at,
        name: user?.name || `Provider ${n.provider_code || n.id.slice(-6)}`,
        phone: user?.phone || '',
      };
    });

    res.json(result);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

export const updateLiveLocation = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { latitude, longitude } = req.body;
    req.body = { ...req.body, lat: latitude, lng: longitude };
    return updateProviderLocationHttp(req, res);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

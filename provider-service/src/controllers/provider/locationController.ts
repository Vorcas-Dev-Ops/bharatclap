import { Request, Response } from 'express';
import { AuthRequest } from '../../middleware/authMiddleware';
import { getDb } from '../../config/db';
import { ProviderRepository } from '../../repositories/providerRepository';
import {
  emitProviderLocationChanged,
} from '../../services/socketService';
import { getUsersBatch } from '../../utils/internalApi';
import { calculateDistanceMeters } from '../../utils/geoHelper';
import { LOCATION_CONFIG } from '../../config/locationConfig';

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

// @desc    Update provider live location (HTTP)
// @route   POST /api/providers/location/update
// @access  Private/Provider
export const updateProviderLocationHttp = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const { lat, lng, heading, speed, accuracy, booking_id } = req.body;

    if (lat === undefined || lng === undefined || isNaN(Number(lat)) || isNaN(Number(lng))) {
      res.status(400).json({ message: 'Valid latitude and longitude are required' });
      return;
    }

    const numericLat = Number(lat);
    const numericLng = Number(lng);

    if (numericLat < -90 || numericLat > 90 || numericLng < -180 || numericLng > 180) {
      res.status(400).json({ message: 'Latitude must be between -90 and 90, Longitude between -180 and 180' });
      return;
    }

    if (accuracy !== undefined && Number(accuracy) > LOCATION_CONFIG.LOCATION_ACCURACY_THRESHOLD) {
      res.status(200).json({ message: `Location update ignored: accuracy exceeds ${LOCATION_CONFIG.LOCATION_ACCURACY_THRESHOLD}m` });
      return;
    }

    const userIdStr = String(req.user?.id || req.user?._id);
    const provider = await ProviderRepository.findByUserId(userIdStr);
    if (!provider) {
      res.status(404).json({ message: 'Provider profile not found' });
      return;
    }

    const timestamp = new Date();
    const currentStatus: 'idle' | 'on_job' | 'offline' = provider.is_busy ? 'on_job' : 'idle';

    // Update location in PostGIS
    await ProviderRepository.updateLocation(provider.id, numericLat, numericLng);
    await db.query(
      `UPDATE provider.providers
       SET is_online = TRUE,
           availability_status = CASE WHEN availability_status = 'offline' OR availability_status IS NULL THEN 'available' ELSE availability_status END,
           updated_at = NOW()
       WHERE id = $1`,
      [provider.id]
    );

    // Also record in location history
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
      // The history is a diagnostic trail, not the source of truth — a failure
      // here must not fail the location update. It IS logged, so a broken
      // history insert is visible instead of silently lost.
      console.warn('[updateProviderLocationHttp] location history insert failed:', historyErr?.message || historyErr);
    }

    // The socket delta is the ONLY consumer of the location event. The
    // authoritative state lives in the database (`live_location` +
    // `live_location_updated_at`), which the dispatch query reads directly.
    emitProviderLocationChanged({
      provider_id: provider.id,
      name: (req.user as any)?.name || 'Provider',
      coordinates: [numericLng, numericLat],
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
                  ST_Y(p.live_location::geometry) AS latitude,
                  ST_X(p.live_location::geometry) AS longitude,
                  p.live_location_updated_at,
                  p.updated_at
           FROM provider.providers p
           WHERE p.deleted_at IS NULL`
        : `SELECT p.id, p.user_id, p.provider_code, p.availability_status, p.is_busy, p.is_online,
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
        lastUpdatedAt: provider.live_location_updated_at ?? provider.updated_at,
        name: user?.name || `Provider ${provider.provider_code || provider.id.slice(-6)}`,
        phone: user?.phone || '',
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

import { Pool } from 'pg';
import { getDb } from '../config/db';

export interface CityRecord {
  id: string;
  code: string;
  name: string;
  state: string;
  status: 'LIVE' | 'COMING_SOON' | 'PAUSED' | 'HIDDEN';
  aliases: string[];
  launch_date: string | null;
  is_default: boolean;
}

export interface ServiceAreaMatch {
  area_id: string;
  area_name: string;
  city_id: string;
  city_code: string;
  city_name: string;
  city_state: string;
  city_status: string;
  /** service_ids enabled in this area (empty = all services available) */
  enabled_service_ids: string[];
}

export type ServiceabilityStatus = 'LIVE' | 'COMING_SOON' | 'NOT_SERVED' | 'PARTIAL';

export interface ServiceabilityResult {
  status: ServiceabilityStatus;
  city_id: string | null;
  city_code: string | null;
  city_name: string | null;
  area_id: string | null;
  area_name: string | null;
  /** IDs of services available at this location; null = all */
  available_service_ids: string[] | null;
  /** How the location was resolved — booking enforcement should reject 'pincode' as provisional */
  resolved_by: 'polygon' | 'pincode' | 'proximity' | null;
  message: string;
}

export class ServiceabilityRepository {
  private static get pool(): Pool {
    return getDb();
  }

  /**
   * Resolve serviceability for a lat/lng point.
   * 1. Check active service_areas by polygon containment (ST_Covers), ordered by priority DESC.
   * 2. If no polygon match, check by pincode if provided.
   * 3. If area matched, return city info + per-area service toggles.
   * 4. If no area but city is LIVE/COMING_SOON, return city-level status.
   */
  static async checkByCoordinates(lat: number, lng: number, pincode?: string): Promise<ServiceabilityResult> {
    const pool = this.pool;

    // Step 1: polygon match (highest priority wins)
    const polygonResult = await pool.query<ServiceAreaMatch>(
      `SELECT
         sa.id           AS area_id,
         sa.name         AS area_name,
         c.id            AS city_id,
         c.code          AS city_code,
         c.name          AS city_name,
         c.state         AS city_state,
         c.status::text  AS city_status,
         COALESCE(
           (SELECT array_agg(sas.service_id::text)
            FROM catalog.service_area_services sas
            WHERE sas.service_area_id = sa.id AND sas.is_enabled = true),
           ARRAY[]::text[]
         ) AS enabled_service_ids
       FROM catalog.service_areas sa
       JOIN catalog.cities c ON c.id = sa.city_id
       WHERE sa.status = 'active'
         AND sa.polygon IS NOT NULL
         AND ST_Covers(sa.polygon, ST_SetSRID(ST_MakePoint($2, $1), 4326)::geography)
       ORDER BY sa.priority DESC
       LIMIT 1`,
      [lat, lng]
    );

    if (polygonResult.rows.length > 0) {
      return this.buildResult(polygonResult.rows[0], 'polygon');
    }

    // Step 2: pincode fallback
    if (pincode) {
      const pincodeResult = await pool.query<ServiceAreaMatch>(
        `SELECT
           sa.id           AS area_id,
           sa.name         AS area_name,
           c.id            AS city_id,
           c.code          AS city_code,
           c.name          AS city_name,
           c.state         AS city_state,
           c.status::text  AS city_status,
           COALESCE(
             (SELECT array_agg(sas.service_id::text)
              FROM catalog.service_area_services sas
              WHERE sas.service_area_id = sa.id AND sas.is_enabled = true),
             ARRAY[]::text[]
           ) AS enabled_service_ids
         FROM catalog.service_areas sa
         JOIN catalog.cities c ON c.id = sa.city_id
         WHERE sa.status = 'active'
           AND $1 = ANY(sa.pincodes)
         ORDER BY sa.priority DESC
         LIMIT 1`,
        [pincode]
      );

      if (pincodeResult.rows.length > 0) {
        return this.buildResult(pincodeResult.rows[0], 'pincode');
      }
    }

    // Step 3: no area match — try to identify the city by proximity (50km radius)
    const cityResult = await pool.query(
      `SELECT DISTINCT ON (c.id)
         c.id, c.code, c.name, c.state, c.status::text AS status
       FROM catalog.service_areas sa
       JOIN catalog.cities c ON c.id = sa.city_id
       WHERE sa.polygon IS NOT NULL
         AND ST_DWithin(sa.polygon, ST_SetSRID(ST_MakePoint($2, $1), 4326)::geography, 50000)
       ORDER BY c.id, ST_Distance(sa.polygon, ST_SetSRID(ST_MakePoint($2, $1), 4326)::geography) ASC
       LIMIT 1`,
      [lat, lng]
    );

    if (cityResult.rows.length > 0) {
      const city = cityResult.rows[0];
      if (city.status === 'COMING_SOON') {
        return {
          status: 'COMING_SOON',
          city_id: city.id,
          city_code: city.code,
          city_name: city.name,
          area_id: null,
          area_name: null,
          available_service_ids: null,
          resolved_by: 'proximity',
          message: `We're expanding to ${city.name} soon!`,
        };
      }
    }

    return {
      status: 'NOT_SERVED',
      city_id: null,
      city_code: null,
      city_name: null,
      area_id: null,
      area_name: null,
      available_service_ids: null,
      resolved_by: null,
      message: "We don't serve this area yet. Try another address or get notified when we launch.",
    };
  }

  /** Resolve serviceability by pincode only (no coordinates). */
  static async checkByPincode(pincode: string): Promise<ServiceabilityResult> {
    const pool = this.pool;

    const result = await pool.query<ServiceAreaMatch>(
      `SELECT
         sa.id           AS area_id,
         sa.name         AS area_name,
         c.id            AS city_id,
         c.code          AS city_code,
         c.name          AS city_name,
         c.state         AS city_state,
         c.status::text  AS city_status,
         COALESCE(
           (SELECT array_agg(sas.service_id::text)
            FROM catalog.service_area_services sas
            WHERE sas.service_area_id = sa.id AND sas.is_enabled = true),
           ARRAY[]::text[]
         ) AS enabled_service_ids
       FROM catalog.service_areas sa
       JOIN catalog.cities c ON c.id = sa.city_id
       WHERE sa.status = 'active'
         AND $1 = ANY(sa.pincodes)
       ORDER BY sa.priority DESC
       LIMIT 1`,
      [pincode]
    );

    if (result.rows.length > 0) {
      return this.buildResult(result.rows[0], 'pincode');
    }

    return {
      status: 'NOT_SERVED',
      city_id: null,
      city_code: null,
      city_name: null,
      area_id: null,
      area_name: null,
      available_service_ids: null,
      resolved_by: null,
      message: "We don't serve this pincode yet.",
    };
  }

  /** Get all cities visible to the public (not HIDDEN). */
  static async getCities(): Promise<CityRecord[]> {
    const result = await this.pool.query(
      `SELECT id, code, name, state, status::text AS status, aliases, launch_date
       FROM catalog.cities
       WHERE status != 'HIDDEN'
       ORDER BY
         CASE status::text WHEN 'LIVE' THEN 0 WHEN 'COMING_SOON' THEN 1 WHEN 'PAUSED' THEN 2 END,
         name ASC`
    );
    return result.rows.map((row) => ({
      ...row,
      // ponytail: default city is the first LIVE one; no separate column needed
      is_default: false,
    }));
  }

  /** Join waitlist (idempotent via unique constraints). */
  static async joinWaitlist(data: {
    user_id?: string;
    mobile?: string;
    email?: string;
    city_id: string;
    pincode?: string;
    latitude?: number;
    longitude?: number;
    consent_given: boolean;
  }): Promise<{ id: string; already_existed: boolean }> {
    const pool = this.pool;

    // Upsert: ON CONFLICT on the unique partial indexes
    const result = await pool.query(
      `INSERT INTO catalog.waitlist
         (user_id, mobile, email, city_id, pincode, latitude, longitude, consent_given, consent_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $8 THEN NOW() ELSE NULL END)
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [
        data.user_id || null,
        data.mobile || null,
        data.email || null,
        data.city_id,
        data.pincode || null,
        data.latitude ?? null,
        data.longitude ?? null,
        data.consent_given,
      ]
    );

    if (result.rows.length > 0) {
      return { id: result.rows[0].id, already_existed: false };
    }

    // Already exists — find and return existing
    const existing = await pool.query(
      `SELECT id FROM catalog.waitlist
       WHERE city_id = $1
         AND withdrawn_at IS NULL
         AND (
           (user_id = $2 AND $2 IS NOT NULL)
           OR (mobile = $3 AND user_id IS NULL AND $3 IS NOT NULL)
         )
       LIMIT 1`,
      [data.city_id, data.user_id || null, data.mobile || null]
    );

    return {
      id: existing.rows[0]?.id || '',
      already_existed: true,
    };
  }

  /** Withdraw waitlist consent (DPDP compliance). */
  static async withdrawWaitlist(user_id: string, city_id: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE catalog.waitlist
       SET withdrawn_at = NOW()
       WHERE user_id = $1 AND city_id = $2 AND withdrawn_at IS NULL`,
      [user_id, city_id]
    );
    return (result.rowCount ?? 0) > 0;
  }

  // ── Private helpers ──────────────────────────────────────────────────

  private static buildResult(match: ServiceAreaMatch, resolvedBy: 'polygon' | 'pincode'): ServiceabilityResult {
    const cityStatus = match.city_status as 'LIVE' | 'COMING_SOON' | 'PAUSED' | 'HIDDEN';
    const enabledIds = match.enabled_service_ids?.filter(Boolean) ?? [];

    if (cityStatus !== 'LIVE') {
      return {
        status: cityStatus === 'COMING_SOON' ? 'COMING_SOON' : 'NOT_SERVED',
        city_id: match.city_id,
        city_code: match.city_code,
        city_name: match.city_name,
        area_id: match.area_id,
        area_name: match.area_name,
        available_service_ids: null,
        resolved_by: resolvedBy,
        message: cityStatus === 'COMING_SOON'
          ? `We're expanding to ${match.city_name} soon!`
          : `Services are currently paused in ${match.city_name}.`,
      };
    }

    // City is LIVE, area is active
    // If service_area_services has rows, it's a partial toggle; otherwise all services are available
    const isPartial = enabledIds.length > 0;

    return {
      status: isPartial ? 'PARTIAL' : 'LIVE',
      city_id: match.city_id,
      city_code: match.city_code,
      city_name: match.city_name,
      area_id: match.area_id,
      area_name: match.area_name,
      available_service_ids: isPartial ? enabledIds : null,
      resolved_by: resolvedBy,
      message: isPartial
        ? `Some services are available in ${match.area_name}, ${match.city_name}.`
        : `All services available in ${match.area_name}, ${match.city_name}.`,
    };
  }
}

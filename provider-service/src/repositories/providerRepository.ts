import { Pool, PoolClient } from 'pg';
import { getDb } from '../config/db';
import { buildDispatchMetricsSql } from '@bharatclap/shared';
import type { DispatchCandidateMetrics } from '../services/dispatch/candidateRanking';

export interface ProviderEntity {
  id: string;
  _id: string;
  user_id: string;
  userId: string;
  provider_code?: string;
  providerCode?: string;
  availability_status: 'available' | 'busy' | 'offline' | 'break' | 'vacation' | 'blocked';
  status: 'active' | 'suspended' | 'blocked';
  is_online: boolean;
  is_busy: boolean;
  kyc_status: 'pending' | 'verified' | 'rejected';
  is_verified: boolean;
  gender?: string;
  wallet_balance: number;
  walletBalance: number;
  /** Lead-fee credits (migration 092): one credit waives one ₹100 lead fee. */
  lead_balance: number;
  leadBalance: number;
  reserved_balance: number;
  credit_limit: number;
  is_wallet_blocked: boolean;
  wallet_status: string;
  wallet_version: number;
  fencing_token: number;
  currency: string;
  rating_count: number;
  average_rating: number;
  rating_sum: number;
  total_rated_jobs: number;
  live_location?: {
    latitude: number;
    longitude: number;
  };
  service_radius: number;
  subscription_type?: string;
  subscription_status?: string;
  subscription_start_date?: Date;
  subscription_end_date?: Date;
  subscription_auto_renew: boolean;
  grace_period_end?: Date;
  total_bookings: number;
  successful_bookings: number;
  cancellation_count: number;
  cod_due_balance: number;
  is_dispatch_blocked_by_cod: boolean;
  onboarding_status: 'DRAFT' | 'UNDER_REVIEW' | 'ACTION_REQUIRED' | 'APPROVED' | 'REJECTED' | 'SUSPENDED';
  kyc_rejection_reason?: string | null;
  onboarding_step: number;
  onboarding_draft?: any;
  kit_payment_status?: string;
  kit_payment_id?: string;
  kit_payment_date?: Date;
  kit_collection_id?: string;
  kit_collection_status?: string;
  kit_collected_at?: Date;
  kit_collected_by?: string;
  kit_collected_by_name?: string;
  kit_collection_hub_snapshot?: any;
  access_status?: 'PENDING' | 'ACTIVE' | 'EXPIRED';
  access_type?: 'NONE' | 'FREE' | 'SUBSCRIPTION';
  razorpay_contact_id?: string;
  razorpay_fund_account_id?: string;
  razorpay_account_status?: string;
  pan_number?: string;
  pan_verified?: boolean;
  is_gst_registered?: boolean;
  gstin?: string;
  version: number;
  legacy_mongo_id?: string;
  created_at: Date;
  updated_at: Date;
  deleted_at?: Date | null;
  bank_details?: {
    account_holder_name: string;
    account_number_last4?: string;
    ifsc_code: string;
    bank_name?: string;
    branch?: string;
    status: string;
    verified_at?: Date;
  };
  service_locations?: any[];
  aadhaar_last4?: string;
  verification_docs?: {
    selfie_url?: string;
    id_proof_url?: string;
    aadhaar_front_url?: string;
    aadhaar_back_url?: string;
  };
}

export const mapProviderRow = (row: any): ProviderEntity => {
  if (!row) return null as any;
  const idStr = String(row.id);
  const userIdStr = String(row.user_id);

  let live_location: { latitude: number; longitude: number } | undefined = undefined;
  if (row.latitude !== null && row.longitude !== null && row.latitude !== undefined && row.longitude !== undefined) {
    live_location = {
      latitude: Number(row.latitude),
      longitude: Number(row.longitude),
    };
  }

  return {
    id: idStr,
    _id: idStr,
    user_id: userIdStr,
    userId: userIdStr,
    provider_code: row.provider_code,
    providerCode: row.provider_code,
    availability_status: row.availability_status || 'offline',
    status: row.status || 'active',
    is_online: Boolean(row.is_online),
    is_busy: Boolean(row.is_busy),
    kyc_status: row.kyc_status || 'pending',
    is_verified: Boolean(row.is_verified),
    gender: row.gender,
    wallet_balance: Number(row.wallet_balance) || 0,
    walletBalance: Number(row.wallet_balance) || 0,
    // Lead-fee credits (migration 092). One credit waives one ₹100 lead fee.
    lead_balance: Number(row.lead_balance) || 0,
    leadBalance: Number(row.lead_balance) || 0,
    reserved_balance: Number(row.reserved_balance) || 0,
    credit_limit: Number(row.credit_limit) || 0,
    is_wallet_blocked: Boolean(row.is_wallet_blocked),
    wallet_status: row.wallet_status || 'active',
    wallet_version: Number(row.wallet_version) || 0,
    fencing_token: Number(row.fencing_token) || 0,
    currency: row.currency || 'INR',
    rating_count: Number(row.rating_count) || 0,
    average_rating: Number(row.average_rating) || 4.5,
    rating_sum: Number(row.rating_sum) || 0,
    total_rated_jobs: Number(row.total_rated_jobs) || 0,
    live_location,
    service_radius: Number(row.service_radius) || 10000,
    subscription_type: row.subscription_type,
    subscription_status: row.subscription_status,
    subscription_start_date: row.subscription_start_date ? new Date(row.subscription_start_date) : undefined,
    subscription_end_date: row.subscription_end_date ? new Date(row.subscription_end_date) : undefined,
    subscription_auto_renew: Boolean(row.subscription_auto_renew),
    grace_period_end: row.grace_period_end ? new Date(row.grace_period_end) : undefined,
    total_bookings: Number(row.total_bookings) || 0,
    successful_bookings: Number(row.successful_bookings) || 0,
    cancellation_count: Number(row.cancellation_count) || 0,
    cod_due_balance: Number(row.cod_due_balance) || 0,
    is_dispatch_blocked_by_cod: Boolean(row.is_dispatch_blocked_by_cod),
    onboarding_status: row.onboarding_status || 'DRAFT',
    kyc_rejection_reason: row.kyc_rejection_reason || null,
    onboarding_step: Number(row.onboarding_step) || 0,
    onboarding_draft: row.onboarding_draft,
    kit_payment_status: row.kit_payment_status,
    kit_payment_id: row.kit_payment_id,
    kit_payment_date: row.kit_payment_date ? new Date(row.kit_payment_date) : undefined,
    kit_collection_id: row.kit_collection_id,
    kit_collection_status: row.kit_collection_status || 'NOT_APPLICABLE',
    kit_collected_at: row.kit_collected_at ? new Date(row.kit_collected_at) : undefined,
    kit_collected_by: row.kit_collected_by,
    kit_collected_by_name: row.kit_collected_by_name,
    kit_collection_hub_snapshot: row.kit_collection_hub_snapshot,
    access_status: row.access_status,
    access_type: row.access_type,
    razorpay_contact_id: row.razorpay_contact_id,
    razorpay_fund_account_id: row.razorpay_fund_account_id,
    razorpay_account_status: row.razorpay_account_status,
    pan_number: row.pan_number,
    pan_verified: Boolean(row.pan_verified),
    is_gst_registered: Boolean(row.is_gst_registered),
    gstin: row.gstin,
    version: Number(row.version) || 1,
    legacy_mongo_id: row.legacy_mongo_id,
    created_at: new Date(row.created_at || Date.now()),
    updated_at: new Date(row.updated_at || Date.now()),
    // The soft-delete marker. It has to be mapped: the account-state guards
    // check it, and an unmapped field made every "deleted provider" check
    // unreachable.
    deleted_at: row.deleted_at ? new Date(row.deleted_at) : null,
    bank_details: row.account_holder_name ? {
      account_holder_name: row.account_holder_name,
      account_number_last4: row.account_number_last4,
      ifsc_code: row.ifsc_code,
      bank_name: row.bank_name,
      branch: row.branch,
      status: row.bank_status || 'pending',
      verified_at: row.bank_verified_at ? new Date(row.bank_verified_at) : undefined,
    } : undefined,
    // Onboarding evidence (migration 048) — consumed by the app AuthGate and admin review
    service_locations: Array.isArray(row.service_locations) ? row.service_locations : [],
    aadhaar_last4: row.aadhaar_last4 || undefined,
    verification_docs: row.verification_docs && typeof row.verification_docs === 'object' ? row.verification_docs : {}
  };
};

const BASE_PROVIDER_SELECT = `
  SELECT 
    p.*,
    NULL::float AS latitude,
    NULL::float AS longitude,
    b.account_holder_name,
    b.account_number_last4,
    b.ifsc_code,
    b.bank_name,
    b.branch,
    b.status AS bank_status,
    b.verified_at AS bank_verified_at
  FROM provider.providers p
  LEFT JOIN provider.provider_bank_details b ON b.provider_id = p.id
`;

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const isUuid = (val: unknown): val is string => {
  return typeof val === 'string' && UUID_REGEX.test(val);
};

export class ProviderRepository {
  private static get pool(): Pool {
    return getDb();
  }

  static async findById(id: string, client?: PoolClient): Promise<ProviderEntity | null> {
    if (!id) return null;
    const q = client || this.pool;
    if (isUuid(id)) {
      const res = await q.query(
        `${BASE_PROVIDER_SELECT}
         WHERE p.id = $1
           AND p.deleted_at IS NULL
         LIMIT 1`,
        [id]
      );
      if (res.rows[0]) return mapProviderRow(res.rows[0]);
    }
    const legacyRes = await q.query(
      `${BASE_PROVIDER_SELECT}
       WHERE p.legacy_mongo_id = $1
         AND p.deleted_at IS NULL
       LIMIT 1`,
      [id]
    );
    return legacyRes.rows[0] ? mapProviderRow(legacyRes.rows[0]) : null;
  }

  static async findByUserId(userId: string, client?: PoolClient): Promise<ProviderEntity | null> {
    if (!userId) return null;
    const q = client || this.pool;
    if (isUuid(userId)) {
      const res = await q.query(
        `${BASE_PROVIDER_SELECT}
         WHERE p.user_id = $1
           AND p.deleted_at IS NULL
         LIMIT 1`,
        [userId]
      );
      if (res.rows[0]) return mapProviderRow(res.rows[0]);
    }
    const legacyRes = await q.query(
      `${BASE_PROVIDER_SELECT}
       WHERE p.legacy_mongo_id = $1
         AND p.deleted_at IS NULL
       LIMIT 1`,
      [userId]
    );
    return legacyRes.rows[0] ? mapProviderRow(legacyRes.rows[0]) : null;
  }

  /**
   * Looks up the provider row of an auth user WITHOUT the soft-delete filter.
   *
   * `findByUserId` only ever sees live rows, so every "this partner has no
   * provider profile" decision it feeds is wrong for a soft-deleted provider:
   * the deleted row still occupies `ux_provider_user`, so a re-provision attempt
   * dies on a unique violation and the caller turns that into a 500. This is the
   * only lookup that can see the deleted row and let the caller answer with a
   * deliberate state instead of an error.
   *
   * A live row wins over a deleted one when a user somehow has both.
   */
  static async findByUserIdIncludingDeleted(userId: string, client?: PoolClient): Promise<ProviderEntity | null> {
    if (!userId) return null;
    const q = client || this.pool;
    if (isUuid(userId)) {
      const res = await q.query(
        `${BASE_PROVIDER_SELECT}
         WHERE p.user_id = $1
         ORDER BY (p.deleted_at IS NULL) DESC, p.created_at DESC
         LIMIT 1`,
        [userId]
      );
      if (res.rows[0]) return mapProviderRow(res.rows[0]);
    }
    const legacyRes = await q.query(
      `${BASE_PROVIDER_SELECT}
       WHERE p.legacy_mongo_id = $1
       ORDER BY (p.deleted_at IS NULL) DESC, p.created_at DESC
       LIMIT 1`,
      [userId]
    );
    return legacyRes.rows[0] ? mapProviderRow(legacyRes.rows[0]) : null;
  }

  /**
   * Creates the provider profile of a first-time partner, race-safe.
   *
   * The partner app calls GET /providers/me right after the OTP login and can
   * fire more than one of those requests at once. A plain INSERT then lets one
   * request win and turns the other into `duplicate key value violates unique
   * constraint "ux_provider_user"`. ON CONFLICT DO NOTHING makes the loser fall
   * back to the winner's row instead of failing.
   *
   * `created` tells the caller whether this call is the one that made the row:
   * only the creator may run the once-only wallet bootstrap.
   */
  static async provisionForUser(
    userId: string,
    opts: { availabilityStatus?: string } = {}
  ): Promise<{ provider: ProviderEntity; created: boolean }> {
    const res = await this.pool.query(
      `INSERT INTO provider.providers (
         user_id, availability_status, kyc_status, onboarding_status, onboarding_step
       ) VALUES ($1, COALESCE($2, 'offline'), 'pending', 'DRAFT', 0)
       ON CONFLICT (user_id) DO NOTHING
       RETURNING id`,
      [userId, opts.availabilityStatus || null]
    );

    if (res.rows[0]) {
      const created = await this.findById(res.rows[0].id);
      if (created) return { provider: created, created: true };
    }

    // The row already existed (a concurrent request won the race, or the
    // partner profile was soft-deleted). Re-read it so the caller can tell
    // those two cases apart.
    const existing = await this.findByUserIdIncludingDeleted(userId);
    return { provider: existing!, created: false };
  }

  static async findByProviderCode(code: string): Promise<ProviderEntity | null> {
    const res = await this.pool.query(
      `${BASE_PROVIDER_SELECT}
       WHERE p.provider_code = $1
         AND p.deleted_at IS NULL
       LIMIT 1`,
      [code]
    );
    return res.rows[0] ? mapProviderRow(res.rows[0]) : null;
  }

  static async findByIds(ids: string[]): Promise<ProviderEntity[]> {
    if (!ids || ids.length === 0) return [];
    const validUuids: string[] = [];
    const legacyIds: string[] = [];
    for (const id of ids) {
      if (typeof id === 'string') {
        if (isUuid(id)) validUuids.push(id);
        else legacyIds.push(id);
      }
    }

    if (validUuids.length > 0 && legacyIds.length > 0) {
      const res = await this.pool.query(
        `${BASE_PROVIDER_SELECT}
         WHERE ((p.id = ANY($1) OR p.user_id = ANY($1)) AND p.deleted_at IS NULL)
         UNION ALL
         ${BASE_PROVIDER_SELECT}
         WHERE (p.legacy_mongo_id = ANY($2) AND p.deleted_at IS NULL)`,
        [validUuids, legacyIds]
      );
      return res.rows.map(mapProviderRow);
    } else if (validUuids.length > 0) {
      const res = await this.pool.query(
        `${BASE_PROVIDER_SELECT}
         WHERE (p.id = ANY($1) OR p.user_id = ANY($1))
           AND p.deleted_at IS NULL`,
        [validUuids]
      );
      return res.rows.map(mapProviderRow);
    } else if (legacyIds.length > 0) {
      const res = await this.pool.query(
        `${BASE_PROVIDER_SELECT}
         WHERE p.legacy_mongo_id = ANY($1)
           AND p.deleted_at IS NULL`,
        [legacyIds]
      );
      return res.rows.map(mapProviderRow);
    }
    return [];
  }

  /**
   * PostGIS geospatial candidate query: finds active, verified, online providers within radiusMeters.
   */
  static async findNearby(options: {
    latitude: number;
    longitude: number;
    radiusMeters?: number;
    subserviceId?: string;
    onlyAvailable?: boolean;
    gender?: string;
    staleMinutes?: number;
  }): Promise<(ProviderEntity & { distance_meters: number })[]> {
    const radius = options.radiusMeters || 10000;
    const staleMinutes = options.staleMinutes ?? 5;
    const conditions: string[] = [
      `p.deleted_at IS NULL`,
      `p.status = 'active'`,
      `p.status NOT IN ('blocked', 'suspended')`,
      `p.is_wallet_blocked = FALSE`,
      `p.onboarding_status = 'APPROVED'`,
      `p.kyc_status = 'verified'`,
      `p.kit_payment_status = 'PAID'`,
      `p.kit_collection_status = 'COLLECTED'`,
      `p.access_status = 'ACTIVE'`,
      // Per-partner dispatch eligibility pause (migration 089). Independent of
      // the global subscription-eligibility switch: a paused partner is not a
      // candidate in ANY tier. Their bookings, wallet and app access are not
      // affected by this flag.
      `p.dispatch_paused = FALSE`,
      `p.is_online = TRUE`,
      `p.live_location IS NOT NULL`,
      `ST_DWithin(p.live_location, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography, $3)`
    ];
    const values: any[] = [options.longitude, options.latitude, radius];

    // GPS staleness filter — uses database clock to match job-expiry pattern
    if (staleMinutes > 0) {
      values.push(staleMinutes);
      conditions.push(`(p.live_location_updated_at IS NULL OR p.live_location_updated_at > NOW() - (INTERVAL '1 minute' * $${values.length}))`);
    }

    if (options.onlyAvailable) {
      conditions.push(`p.availability_status = 'available' AND p.is_busy = FALSE`);
    }

    if (options.gender && options.gender !== 'ANY') {
      values.push(options.gender);
      conditions.push(`p.gender = $${values.length}`);
    }

    let joinSubservice = '';
    if (options.subserviceId) {
      values.push(options.subserviceId);
      joinSubservice = `
        INNER JOIN provider.provider_services ps ON ps.provider_id = p.id AND ps.is_active = TRUE
        INNER JOIN provider.provider_service_subservices pss ON pss.provider_service_id = ps.id AND (pss.subservice_id = public.try_uuid($${values.length}))
      `;
    }

    const query = `
      SELECT 
        p.*,
        ST_Y(p.live_location::geometry) AS latitude,
        ST_X(p.live_location::geometry) AS longitude,
        b.account_holder_name,
        b.account_number_last4,
        b.ifsc_code,
        b.bank_name,
        b.branch,
        b.status AS bank_status,
        b.verified_at AS bank_verified_at,
        ST_Distance(p.live_location, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography)::int AS distance_meters
      FROM provider.providers p
      LEFT JOIN provider.provider_bank_details b ON b.provider_id = p.id
      ${joinSubservice}
      WHERE ${conditions.join(' AND ')}
      ORDER BY distance_meters ASC
      LIMIT 50
    `;

    const res = await this.pool.query(query, values);
    return res.rows.map(row => ({
      ...mapProviderRow(row),
      distance_meters: Number(row.distance_meters) || 0
    }));
  }

  /**
   * The grouped dispatch metrics for a set of candidate partners.
   *
   * ONE query returns everything the dispatch machinery needs per candidate:
   *
   *   quotaUsedToday   — how many bookings they have been assigned today
   *                      (the daily booking quota usage). Counted from the
   *                      append-only `booking.assignment_history` ledger plus
   *                      the reconciliation term for assignment shapes that
   *                      write no ledger row.
   *   jobsToday        — bookings assigned to them today (workload signal)
   *   activeJobCount   — bookings they are currently working on
   *   acceptedCount    — accepted offers in the acceptance window
   *   declinedCount    — rejected + expired offers in the acceptance window
   *   genuineReviewCount — completed-job reviews
   *   ratingSum / ratingCount — the raw rating signal (never average_rating,
   *                      which is frozen at 4.50 for every new partner)
   *   hasPriorityPackage — the partner holds an active priority lead package
   *
   * The SQL is built by the SHARED module, so the provider-service candidate
   * filter and the booking-service authoritative gate read the same numbers
   * and cannot drift apart (D16).
   */
  static async getDispatchCandidateMetrics(
    providerDocIds: string[]
  ): Promise<Map<string, DispatchCandidateMetrics>> {
    const result = new Map<string, DispatchCandidateMetrics>();
    const ids = (providerDocIds || []).filter((id) => isUuid(id));
    if (ids.length === 0) return result;

    const sql = buildDispatchMetricsSql('$1', '$2');
    try {
      const res = await this.pool.query(sql.text, [ids, 30]);
      for (const row of res.rows) {
        const key = String(row.provider_doc_id);
        result.set(key, {
          quotaUsedToday: Number(row.quota_used_today) || 0,
          jobsToday: Number(row.jobs_today) || 0,
          activeJobCount: Number(row.active_job_count) || 0,
          acceptedCount: Number(row.accepted_count) || 0,
          declinedCount: Number(row.declined_count) || 0,
          genuineReviewCount: Number(row.genuine_review_count) || 0,
          ratingSum: Number(row.rating_sum) || 0,
          ratingCount: Number(row.rating_count) || 0,
          hasPriorityPackage: Boolean(row.has_priority_package),
        });
      }
    } catch (err: any) {
      // The metrics are an ADVISORY signal for the candidate filter. A failure
      // to read them must never take dispatch down — fall back to the neutral
      // defaults (every candidate looks like it has no quota usage and no
      // rating), which reproduces today's behaviour.
      console.warn(
        `[DISPATCH METRICS] Could not read candidate metrics: ${err?.message || err}`
      );
    }
    return result;
  }

  static async updateLocation(providerId: string, latitude: number, longitude: number): Promise<boolean> {
    if (!providerId) return false;
    // ponytail: single UPDATE sets PostGIS geography + staleness timestamp in one round-trip
    try {
      const sql = `UPDATE provider.providers
         SET live_location = ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography,
             live_location_updated_at = NOW(),
             last_active_at = NOW(),
             updated_at = NOW()
         WHERE ${isUuid(providerId) ? 'id = $1' : 'legacy_mongo_id = $1'}`;
      const res = await this.pool.query(sql, [providerId, longitude, latitude]);
      if ((res.rowCount || 0) > 0) return true;
      // Fallback: try the other key if UUID check was wrong
      if (isUuid(providerId)) {
        const fallback = await this.pool.query(
          `UPDATE provider.providers
           SET live_location = ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography,
               live_location_updated_at = NOW(),
               last_active_at = NOW(),
               updated_at = NOW()
           WHERE legacy_mongo_id = $1`,
          [providerId, longitude, latitude]
        );
        return (fallback.rowCount || 0) > 0;
      }
      return false;
    } catch (_) {
      return false;
    }
  }

  static async updateAvailability(providerId: string, availabilityStatus: string, isOnline?: boolean, isBusy?: boolean): Promise<ProviderEntity | null> {
    if (!providerId) return null;
    const setClauses: string[] = [`availability_status = $2`, `updated_at = NOW()`, `version = version + 1`];
    const values: any[] = [providerId, availabilityStatus];

    if (isOnline !== undefined) {
      values.push(isOnline);
      setClauses.push(`is_online = $${values.length}`);
      if (isOnline) {
        setClauses.push(`last_active_at = NOW()`);
      }
    }
    if (isBusy !== undefined) {
      values.push(isBusy);
      setClauses.push(`is_busy = $${values.length}`);
    }

    let res;
    if (isUuid(providerId)) {
      res = await this.pool.query(
        `UPDATE provider.providers
         SET ${setClauses.join(', ')}
         WHERE id = $1
         RETURNING id`,
        values
      );
      if (res.rows[0]) return this.findById(res.rows[0].id);
    }
    res = await this.pool.query(
      `UPDATE provider.providers
       SET ${setClauses.join(', ')}
       WHERE legacy_mongo_id = $1
       RETURNING id`,
      values
    );
    return res.rows[0] ? this.findById(res.rows[0].id) : null;
  }

  static async updateKyc(providerId: string, kycStatus: string, isVerified: boolean): Promise<ProviderEntity | null> {
    if (!providerId) return null;
    let res;
    if (isUuid(providerId)) {
      res = await this.pool.query(
        `UPDATE provider.providers
         SET kyc_status = $2, is_verified = $3, updated_at = NOW(), version = version + 1
         WHERE id = $1
         RETURNING id`,
        [providerId, kycStatus, isVerified]
      );
      if (res.rows[0]) return this.findById(res.rows[0].id);
    }
    res = await this.pool.query(
      `UPDATE provider.providers
       SET kyc_status = $2, is_verified = $3, updated_at = NOW(), version = version + 1
       WHERE legacy_mongo_id = $1
       RETURNING id`,
      [providerId, kycStatus, isVerified]
    );
    return res.rows[0] ? this.findById(res.rows[0].id) : null;
  }

  static async updateOnboarding(providerId: string, onboardingStatus: string, step?: number, draft?: any): Promise<ProviderEntity | null> {
    if (!providerId) return null;
    const setClauses = [`onboarding_status = $2`, `updated_at = NOW()`, `version = version + 1`];
    const values: any[] = [providerId, onboardingStatus];

    if (step !== undefined) {
      values.push(step);
      setClauses.push(`onboarding_step = $${values.length}`);
    }
    if (draft !== undefined) {
      values.push(JSON.stringify(draft));
      setClauses.push(`onboarding_draft = $${values.length}::jsonb`);
    }

    let res;
    if (isUuid(providerId)) {
      res = await this.pool.query(
        `UPDATE provider.providers
         SET ${setClauses.join(', ')}
         WHERE id = $1
         RETURNING id`,
        values
      );
      if (res.rows[0]) return this.findById(res.rows[0].id);
    }
    res = await this.pool.query(
      `UPDATE provider.providers
       SET ${setClauses.join(', ')}
       WHERE legacy_mongo_id = $1
       RETURNING id`,
      values
    );
    return res.rows[0] ? this.findById(res.rows[0].id) : null;
  }

  static async updateRating(providerId: string, rating: number): Promise<void> {
    if (!providerId) return;
    if (isUuid(providerId)) {
      const res = await this.pool.query(
        `UPDATE provider.providers
         SET rating_count = rating_count + 1,
             total_rated_jobs = total_rated_jobs + 1,
             rating_sum = rating_sum + $2,
             average_rating = ROUND(((rating_sum + $2) / (rating_count + 1))::numeric, 2),
             updated_at = NOW()
         WHERE id = $1`,
        [providerId, rating]
      );
      if ((res.rowCount || 0) > 0) return;
    }
    await this.pool.query(
      `UPDATE provider.providers
       SET rating_count = rating_count + 1,
           total_rated_jobs = total_rated_jobs + 1,
           rating_sum = rating_sum + $2,
           average_rating = ROUND(((rating_sum + $2) / (rating_count + 1))::numeric, 2),
           updated_at = NOW()
       WHERE legacy_mongo_id = $1`,
      [providerId, rating]
    );
  }

  /**
   * Monotonic fencing token allocation
   */
  static async allocateFencingToken(providerId: string, client?: PoolClient): Promise<{ fencingToken: number; walletBalance: number }> {
    if (!providerId) {
      throw new Error(`Provider not found for fencing token allocation: ${providerId}`);
    }
    const q = client || this.pool;
    let res;
    if (isUuid(providerId)) {
      res = await q.query(
        `UPDATE provider.providers
         SET fencing_token = fencing_token + 1,
             updated_at = NOW()
         WHERE id = $1
         RETURNING fencing_token, wallet_balance`,
        [providerId]
      );
      if (res.rows.length > 0) {
        return {
          fencingToken: Number(res.rows[0].fencing_token),
          walletBalance: Number(res.rows[0].wallet_balance),
        };
      }
    }
    res = await q.query(
      `UPDATE provider.providers
       SET fencing_token = fencing_token + 1,
           updated_at = NOW()
       WHERE legacy_mongo_id = $1
       RETURNING fencing_token, wallet_balance`,
      [providerId]
    );
    if (res.rows.length === 0) {
      throw new Error(`Provider not found for fencing token allocation: ${providerId}`);
    }
    return {
      fencingToken: Number(res.rows[0].fencing_token),
      walletBalance: Number(res.rows[0].wallet_balance),
    };
  }

  static async create(data: {
    userId: string;
    providerCode?: string;
    gender?: string;
    onboardingStatus?: string;
  }): Promise<ProviderEntity> {
    const res = await this.pool.query(
      `INSERT INTO provider.providers (
         user_id, provider_code, gender, onboarding_status, wallet_balance, fencing_token, version
       ) VALUES (
         $1, $2, $3, COALESCE($4, 'DRAFT'), 0, 0, 1
       )
       RETURNING id`,
      [data.userId, data.providerCode || null, data.gender || null, data.onboardingStatus]
    );
    const created = await this.findById(res.rows[0].id);
    return created!;
  }
}

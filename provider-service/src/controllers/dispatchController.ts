import { Request, Response } from 'express';
import { getDb } from '../config/db';
import { ProviderRepository } from '../repositories/providerRepository';
import { JobRequestRepository } from '../repositories/jobRequestRepository';
import { WalletRepository } from '../repositories/walletRepository';
import { scheduleEngine } from '../services/schedule/ScheduleEngine';
import { emitToUser } from '../services/socketService';
import { getUsersBatch, sendProviderNotification, getBookingsBatch, getAddressesBatch, getCatalogBatch } from '../utils/internalApi';
import {
  getDispatchConfig,
  calcJobRequestExpiry,
  getSubscriptionEnforcementState,
  type DispatchConfig,
} from '../utils/dispatchExpiry';
import {
  passesWalletEligibility,
  resolveAddressCoordinates,
  DISPATCH_ADDRESS_COORDS_INVALID,
} from '@bharatclap/shared';
import {
  pickBestCandidate,
  type DispatchCandidateMetrics,
} from '../services/dispatch/candidateRanking';

/**
 * Helper to check if two bookings conflict in date and time slot.
 */
export const isScheduleConflicting = (
  scheduledAt1: Date | string | undefined,
  bookingTime1: string | undefined,
  scheduledAt2: Date | string | undefined,
  bookingTime2: string | undefined
): boolean => {
  if (!scheduledAt1 || !scheduledAt2) return false;

  const d1 = new Date(scheduledAt1);
  const d2 = new Date(scheduledAt2);

  if (isNaN(d1.getTime()) || isNaN(d2.getTime())) return false;

  const sameDate =
    d1.getUTCFullYear() === d2.getUTCFullYear() &&
    d1.getUTCMonth() === d2.getUTCMonth() &&
    d1.getUTCDate() === d2.getUTCDate();

  if (!sameDate) return false;

  if (!bookingTime1 || !bookingTime2) return true;

  const t1 = String(bookingTime1).trim().toLowerCase();
  const t2 = String(bookingTime2).trim().toLowerCase();

  if (t1 === t2) return true;

  const extractMinutes = (str: string) => {
    const match = str.match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
    if (!match) return null;
    let h = parseInt(match[1], 10);
    const m = match[2] ? parseInt(match[2], 10) : 0;
    const period = match[3] ? match[3].toLowerCase() : null;
    if (period === 'pm' && h < 12) h += 12;
    if (period === 'am' && h === 12) h = 0;
    return h * 60 + m;
  };

  const min1 = extractMinutes(t1);
  const min2 = extractMinutes(t2);

  if (min1 !== null && min2 !== null) {
    return Math.abs(min1 - min2) < 60;
  }

  return true;
};

export const parseBookingStart = (scheduledAt?: Date | string, bookingTime?: string): Date => {
  const date = scheduledAt ? new Date(scheduledAt) : new Date();
  if (isNaN(date.getTime())) return new Date();

  if (bookingTime) {
    const match = String(bookingTime).match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
    if (match) {
      let h = parseInt(match[1], 10);
      const m = match[2] ? parseInt(match[2], 10) : 0;
      const period = match[3] ? match[3].toLowerCase() : null;
      if (period === 'pm' && h < 12) h += 12;
      if (period === 'am' && h === 12) h = 0;
      date.setHours(h, m, 0, 0);
    }
  }
  return date;
};

/**
 * Filter out candidate providers who are already booked or have calendar conflicts for the requested date & time.
 */
export const filterConflictingProviders = async (
  candidateProviders: any[],
  scheduledAt: Date | string | undefined,
  bookingTime: string | undefined,
  excludeBookingId?: string,
  travelMinutes: number = 15,
  subserviceId?: string
): Promise<any[]> => {
  if (!candidateProviders || candidateProviders.length === 0) return [];
  if (!scheduledAt) return candidateProviders;

  const bookingStart = parseBookingStart(scheduledAt, bookingTime);
  const buffers = await scheduleEngine.resolveBuffers(subserviceId);

  const availableProviders: any[] = [];
  const db = getDb();

  for (const provider of candidateProviders) {
    const pId = String(provider.id || provider._id || provider);
    const fitResult = await scheduleEngine.canBookingFit(
      pId,
      bookingStart,
      60,
      travelMinutes,
      buffers
    );

    if (fitResult.fits) {
      // Legacy fallback check on active requests without calendar blocks
      try {
        const activeRes = await db.query(
          `SELECT booking_id FROM provider.job_requests
           WHERE (provider_id = public.try_uuid($1) OR legacy_mongo_id = $1)
             AND status IN ('accepted', 'pending')`,
          [pId]
        );
        const activeRequests = activeRes.rows;

        let hasLegacyConflict = false;
        if (activeRequests.length > 0) {
          const bookingIds = [...new Set(activeRequests.map((r: any) => String(r.booking_id)).filter(Boolean))];
          const bookings = await getBookingsBatch(bookingIds);
          for (const b of bookings) {
            if (excludeBookingId && (String(b.id || b._id) === String(excludeBookingId) || String(b.booking_id) === String(excludeBookingId))) continue;
            const activeStatuses = ['accepted', 'on_the_way', 'arrived', 'in_progress', 'waiting_start_otp', 'waiting_end_otp', 'service_completed', 'provider_searching', 'pending'];
            if (activeStatuses.includes(b.status) && isScheduleConflicting(b.scheduled_at, b.booking_time, scheduledAt, bookingTime)) {
              hasLegacyConflict = true;
              break;
            }
          }
        }

        if (!hasLegacyConflict) {
          availableProviders.push(provider);
        }
      } catch (_) {
        availableProviders.push(provider);
      }
    }
  }

  return availableProviders;
};

// ─────────────────────────────────────────────────────────────────────────
// ── The candidate filter + the shared ranking picker (D18) ─────────────────
// ─────────────────────────────────────────────────────────────────────────

/**
 * The daily booking quota is ENFORCED when the limit is greater than zero.
 * A limit of zero (or below) means "no daily cap"; the admin panel never
 * offers it and the shared default is 5.
 */
const isQuotaEnforced = (limit: number): boolean => Number.isFinite(limit) && limit > 0;

/**
 * Drop the candidates who have reached the daily booking limit, then pick the
 * single best candidate from what is left.
 *
 * This is the ADVISORY gate (C4.1). The AUTHORITATIVE gate lives in
 * booking-service's assignment transaction (C4.2) — this filter exists so a
 * partner at the limit is never even offered the booking.
 *
 * The ranking is the SHARED picker (`pickBestCandidate`), so P1 (batch), P2
 * (single) and P3 (the admin candidate list) rank identically (D18).
 *
 * Exported so the end-to-end verification script can drive the REAL dispatch
 * decision against the real database — the quota filter and the ranking are
 * only meaningful together.
 */
export const selectBestCandidate = async (
  candidates: any[],
  config: DispatchConfig,
  activeUserIds?: Set<string> | null
): Promise<any | null> => {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;

  const ids = candidates
    .map((c: any) => String(c?.id ?? c?._id ?? ''))
    .filter((id: string) => id.length > 0);

  // ONE grouped query for every metric the picker needs.
  const metrics: Map<string, DispatchCandidateMetrics> =
    await ProviderRepository.getDispatchCandidateMetrics(ids);

  // ── The daily quota (advisory) ──────────────────────────────────────────
  const withinQuota = isQuotaEnforced(config.dailyBookingLimit)
    ? candidates.filter((c: any) => {
        const m = metrics.get(String(c?.id ?? c?._id ?? ''));
        return (m?.quotaUsedToday ?? 0) < config.dailyBookingLimit;
      })
    : candidates;

  if (withinQuota.length === 0) return null;

  const best = pickBestCandidate(withinQuota, metrics, {
    rankingEnabled: config.dispatchRankingEnabled,
    weights: config.weights,
    priors: {
      ratingPriorMean: config.ratingPriorMean,
      ratingPriorStrength: config.ratingPriorStrength,
      acceptancePriorRate: config.acceptancePriorRate,
      acceptancePriorStrength: config.acceptancePriorStrength,
    },
    activeUserIds: activeUserIds ?? null,
    // The New Partner Boost comes from the admin settings, so P1, P2 and P3
    // all apply the same bands.
    newPartnerBoost: config.newPartnerBoost ?? null,
  });

  if (best) best.distance = best.distance_meters || 0;
  return best;
};

/**
 * The auth users whose account is active, for a candidate pool.
 *
 * This is the rule the dispatch path has always used — prefer a candidate
 * whose auth user is active; if NONE of them is active, offer it to anybody.
 * It is applied BEFORE the ranking (not after), so the two dispatch paths
 * cannot diverge (D18).
 */
const resolveActiveUserIds = async (candidates: any[]): Promise<Set<string> | null> => {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  const userIds = candidates.map((c: any) => String(c?.user_id)).filter(Boolean);
  if (userIds.length === 0) return null;
  const users = await getUsersBatch(userIds).catch(() => []);
  if (!Array.isArray(users) || users.length === 0) return null;
  return new Set(users.map((u: any) => String(u.id || u._id)));
};

// ── Tier 3 distance ───────────────────────────────────────────────────────
//
// Tier 3 used to force `distance_meters = 0` and had NO ORDER BY at all, so
// the fallback tier picked an arbitrary row (D18). The real distance needs
// `provider.providers.live_location` (migration 056). Where that column is
// absent the tier still sorts deterministically by provider id.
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

/**
 * The Tier 3 candidate query.
 *
 * The distance is the REAL distance (no radius filter — Tier 3 is the
 * fallback pool) and the ordering is deterministic:
 *
 *   ORDER BY distance_meters ASC, p.id ASC
 *
 * Exported so the end-to-end verification script can run the REAL Tier-3 query
 * against the live schema (with the real PostGIS distance) instead of a copy
 * of it.
 */
export const buildTier3Query = (withDistance: boolean): string => {
  const distanceExpr = withDistance
    ? `ST_Distance(p.live_location, ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography)::int`
    : `0`;
  return `SELECT p.*, ${distanceExpr} AS distance_meters
          FROM provider.providers p
          WHERE p.id::text = ANY($1)
            AND p.kyc_status = 'verified'
            AND p.status = 'active'
            AND p.deleted_at IS NULL
            AND p.dispatch_paused = FALSE
            AND (p.is_wallet_blocked = FALSE OR p.subscription_type = 'free_access')
          ORDER BY distance_meters ASC, p.id ASC
          LIMIT 50`;
};

// @desc    Internal API to dispatch booking to nearby providers
// @route   POST /api/providers/internal/dispatch
// @access  Internal
export const dispatchToProviders = async (req: Request, res: Response): Promise<void> => {
  try {
    const db = getDb();
    let { booking, address } = req.body;

    if (!booking && req.body.booking_id) {
      const bookings = await getBookingsBatch([req.body.booking_id]);
      if (bookings.length > 0) {
        booking = bookings[0];
      }
    }
    if (booking && !address && booking.address_id) {
      const addresses = await getAddressesBatch([String(booking.address_id)]);
      if (addresses.length > 0) {
        address = addresses[0];
      }
    }

    if (!booking || !address) {
      res.status(400).json({ message: 'Booking and address required' });
      return;
    }

    const graceMinutes = Number(process.env.BOOKING_START_GRACE_MINUTES) || 60;
    const graceMs = graceMinutes * 60 * 1000;
    if (booking.scheduled_at && new Date(booking.scheduled_at).getTime() < (Date.now() - graceMs)) {
      console.log(`[DISPATCH] ⛔ Refusing stale booking ${booking.id || booking._id || booking.booking_id} (scheduled: ${booking.scheduled_at})`);
      res.json({ message: 'Booking is past scheduled grace period', provider_id: null, stale: true });
      return;
    }

    const bookingIdStr = String(booking.id || booking._id || booking.booking_id);

    // ── The dispatch point ─────────────────────────────────────────────────
    // The address payload carries the coordinates as SCALAR `latitude` /
    // `longitude` columns — there is no GeoJSON object on it — so the
    // coordinates are resolved by the shared resolver.
    //
    // A dispatch point that cannot be resolved is NEVER guessed. Dispatching
    // from a hard-coded city centre would offer the booking to partners who
    // are nowhere near the customer, so the request is rejected with a 422
    // and NOTHING is dispatched.
    const resolvedCoords = resolveAddressCoordinates(address);
    if (!resolvedCoords.ok) {
      console.warn(
        `[DISPATCH] ⛔ Refusing dispatch for booking ${bookingIdStr}: ${resolvedCoords.code} — ${resolvedCoords.message}`
      );
      res.status(422).json({
        error: DISPATCH_ADDRESS_COORDS_INVALID,
        code: resolvedCoords.code,
        message: resolvedCoords.message,
        booking_id: bookingIdStr,
      });
      return;
    }

    const userLng = resolvedCoords.longitude;
    const userLat = resolvedCoords.latitude;

    // Exclude already-offered providers for this booking
    const existingReqsRes = await db.query(
      `SELECT provider_id FROM provider.job_requests WHERE booking_id::text = $1`,
      [bookingIdStr]
    );
    const alreadyOfferedIds = new Set(existingReqsRes.rows.map((r: any) => String(r.provider_id)));

    // Fetch providers registered for this subservice
    const subserviceIdStr = String(booking.subservice_id);
    const providerServicesRes = await db.query(
      `SELECT ps.id, ps.provider_id
       FROM provider.provider_services ps
       INNER JOIN provider.provider_service_subservices pss ON pss.provider_service_id = ps.id
       WHERE (pss.subservice_id = public.try_uuid($1))
         AND ps.is_active = TRUE`,
      [subserviceIdStr]
    );

    let providerServices = providerServicesRes.rows;
    if (alreadyOfferedIds.size > 0) {
      providerServices = providerServices.filter((ps: any) => !alreadyOfferedIds.has(String(ps.provider_id)));
    }

    if (providerServices.length === 0) {
      console.log(`[SUPPLY GAP] Zero registered providers found for booking ${booking.booking_id || bookingIdStr} (subservice: ${booking.subservice_id}).`);
      res.json({ message: 'No registered providers found for this service', provider_id: null });
      return;
    }

    const normalizeGender = (g?: string | null): 'MALE' | 'FEMALE' | 'ANY' => {
      if (!g) return 'ANY';
      const up = g.trim().toUpperCase();
      if (up === 'MALE' || up === 'MEN' || up === 'MAN') return 'MALE';
      if (up === 'FEMALE' || up === 'WOMEN' || up === 'WOMAN') return 'FEMALE';
      return 'ANY';
    };

    const isSalonService = (sub?: any): boolean => {
      if (!sub) return false;
      const cat = String(sub.category_name || sub.category_id || '').toUpperCase();
      const name = String(sub.subservice_name || sub.name || '').toUpperCase();
      return cat.includes('SALON') || cat.includes('BEAUTY') || cat.includes('GROOMING') ||
             name.includes('HAIRCUT') || name.includes('FACIAL') || name.includes('BEARD') || name.includes('WAXING') || name.includes('MAKEUP');
    };

    const catalogData = await getCatalogBatch([subserviceIdStr], [], [], []).catch(() => ({ subservices: [] }));
    const subservice = catalogData.subservices?.[0];
    
    const catReqGender = isSalonService(subservice) 
      ? normalizeGender(subservice?.required_gender || subservice?.genderApplicability)
      : 'ANY';
    const bookPrefGender = normalizeGender(booking.preferred_gender);

    let effectiveGender: 'MALE' | 'FEMALE' | 'ANY' = catReqGender;
    if (catReqGender === 'ANY' && bookPrefGender !== 'ANY') {
      effectiveGender = bookPrefGender;
    }

    const qualifiedIds = providerServices.map((ps: any) => String(ps.provider_id));

    // Lead fee config: resolve subservice -> service -> category_id
    const feeRes = await db.query(
      `SELECT fee_amount FROM provider.lead_fee_configs 
       WHERE category_id = (
         SELECT s.category_id FROM catalog.subservices ss 
         JOIN catalog.services s ON s.id = ss.service_id 
         WHERE ss.id = public.try_uuid($1) LIMIT 1
       )
       OR category_id = public.try_uuid($1)
       OR category_id IS NULL
       ORDER BY (category_id IS NOT NULL) DESC
       LIMIT 1`,
      [subserviceIdStr]
    );
    const leadFee = feeRes.rows[0] ? Number(feeRes.rows[0].fee_amount) : 100;

    // Resolve the global subscription-eligibility enforcement state ONCE per
    // dispatch, so every tier in this request sees the same value.
    const enforcementState = await getSubscriptionEnforcementState();

    // The dispatch configuration (daily quota limit, ranking weights, the
    // ranking kill switch) is resolved ONCE per dispatch as well.
    const config = await getDispatchConfig();

    let bestProvider: any = null;

    // ── TIER 1: Online + Verified + Not Busy + GPS within 30km ─────────────────
    try {
      const candidates = await ProviderRepository.findNearby({
        latitude: userLat,
        longitude: userLng,
        radiusMeters: 30000,
        subserviceId: subserviceIdStr,
        onlyAvailable: true,
        gender: effectiveGender
      });

      const eligibleTier1 = candidates.filter(p => {
        if (alreadyOfferedIds.has(String(p.id))) return false;
        // Wallet / lead-fee gate. passesWalletEligibility is the single
        // implementation of the rule, so the subscription-eligibility pause
        // switch applies identically in every tier of every dispatch path.
        return passesWalletEligibility(p, leadFee, enforcementState);
      });

      if (eligibleTier1.length > 0) {
        const availableTier1 = await filterConflictingProviders(eligibleTier1, booking.scheduled_at, booking.booking_time);
        if (availableTier1.length > 0) {
          const activeSet = await resolveActiveUserIds(availableTier1);
          bestProvider = await selectBestCandidate(availableTier1, config, activeSet);
        }
      }
    } catch (e: any) {
      console.warn(`[DISPATCH] Tier 1 error: ${e.message}`);
    }

    // ── TIER 2: Verified (offline OK) + GPS within 30km ────────────────────────
    if (!bestProvider) {
      try {
        const candidates = await ProviderRepository.findNearby({
          latitude: userLat,
          longitude: userLng,
          radiusMeters: 30000,
          subserviceId: subserviceIdStr,
          onlyAvailable: false,
          gender: effectiveGender
        });

        const eligibleTier2 = candidates.filter(p => {
          if (alreadyOfferedIds.has(String(p.id))) return false;
          return passesWalletEligibility(p, leadFee, enforcementState);
        });

        if (eligibleTier2.length > 0) {
          const availableTier2 = await filterConflictingProviders(eligibleTier2, booking.scheduled_at, booking.booking_time);
          if (availableTier2.length > 0) {
            const activeSet = await resolveActiveUserIds(availableTier2);
            bestProvider = await selectBestCandidate(availableTier2, config, activeSet);
          }
        }
      } catch (e: any) {
        console.warn(`[DISPATCH] Tier 2 error: ${e.message}`);
      }
    }

    // ── TIER 3: Any verified provider for this subservice (fallback) ───────────
    if (!bestProvider) {
      try {
        const withDistance = await hasLiveLocationColumn(db);
        const t3Res = await db.query(
          buildTier3Query(withDistance),
          withDistance ? [qualifiedIds, userLng, userLat] : [qualifiedIds]
        );
        const t3Matches = t3Res.rows.map(r => ({ ...r, id: String(r.id), _id: String(r.id) }));
        // The already-offered partners are excluded here too, so a partner who
        // rejected or let the offer expire is not offered the same booking
        // again by the fallback tier.
        const filteredT3 = t3Matches.filter(p => !alreadyOfferedIds.has(String(p.id)));

        if (filteredT3.length > 0) {
          const availableTier3 = await filterConflictingProviders(filteredT3, booking.scheduled_at, booking.booking_time);
          if (availableTier3.length > 0) {
            const activeSet = await resolveActiveUserIds(availableTier3);
            bestProvider = await selectBestCandidate(availableTier3, config, activeSet);
          }
        }
      } catch (e: any) {
        console.warn(`[DISPATCH] Tier 3 error: ${e.message}`);
      }
    }

    if (!bestProvider) {
      res.json({ message: 'No provider found', provider_id: null });
      return;
    }

    if (booking.provider_search_expires_at &&
        new Date(booking.provider_search_expires_at) <= new Date()) {
      res.json({ message: 'Booking search expired', provider_id: null });
      return;
    }
    const timeoutSec = config.tier1Timeout || config.acceptanceSec;
    const expiresAt = booking.provider_search_expires_at
      ? calcJobRequestExpiry(new Date(booking.provider_search_expires_at), timeoutSec)
      : new Date(Date.now() + timeoutSec * 1000);

    const providerIdStr = String(bestProvider.id || bestProvider._id);

    let jobRequest = await JobRequestRepository.findByBookingAndProvider(bookingIdStr, providerIdStr);
    
    if (!jobRequest) {
      const distMeters = Math.round(bestProvider.distance || 0);
      const distKm = distMeters > 0 ? Math.round((distMeters / 1000) * 10) / 10 : 3.0;
      const estMins = Math.max(5, Math.round((distKm / 25) * 60));

      try {
        jobRequest = await JobRequestRepository.create({
          bookingId: bookingIdStr,
          providerId: providerIdStr,
          status: 'pending',
          expiresAt: expiresAt
        });
      } catch (insertErr: any) {
        if (insertErr.code === '23505') {
          jobRequest = await JobRequestRepository.findByBookingAndProvider(bookingIdStr, providerIdStr);
        } else {
          throw insertErr;
        }
      }

      // Enforce Hold Reservation (idempotent: only hold once per provider/booking)
      try {
        const existingHold = await db.query(
          `SELECT id FROM provider.wallet_transactions 
           WHERE provider_id = $1 AND reference_id = $2 AND type = 'hold' LIMIT 1`,
          [providerIdStr, bookingIdStr]
        );
        if (existingHold.rows.length === 0) {
          await WalletRepository.recordTransaction({
            providerId: providerIdStr,
            type: 'hold',
            amount: leadFee,
            referenceType: 'booking_lead_fee',
            referenceId: bookingIdStr,
            description: `Hold lead fee for booking dispatch #${booking.booking_id || bookingIdStr}`
          });
        }
      } catch (err: any) {
        console.warn(`[DISPATCH] Hold transaction error: ${err.message}`);
      }
    }

    // Emit Socket Events
    if (jobRequest) {
      emitToUser(String(bestProvider.user_id), 'booking_assigned', {
        request_id: jobRequest.id,
        booking_id: bookingIdStr,
        display_id: booking.booking_id,
        service_name: booking.variant_name || 'New Service Request',
        amount: booking.payable_amount,
        location: {
          address: address?.address_line || '',
          city: address?.city || '',
          pincode: address?.pincode || '',
          distance: bestProvider.distance ? (bestProvider.distance / 1000).toFixed(1) + ' km' : 'Nearby'
        },
        scheduled_at: booking.scheduled_at,
        booking_time: booking.booking_time,
        expires_at: expiresAt
      });

      sendProviderNotification(
        String(bestProvider.user_id),
        'New Booking Request',
        `You have received a new booking request for ${booking.variant_name || 'Service'} of ₹${booking.payable_amount}.`,
        'booking_alert',
        { booking_id: bookingIdStr, request_id: jobRequest.id }
      ).catch(err => console.error('[NOTIFICATION] Failed to send new booking notification:', err));
    }

    emitToUser(String(booking.user_id), 'booking_status_update', {
      booking_id: bookingIdStr,
      status: 'provider_searching',
      message: 'A provider has been found! Waiting for their confirmation.'
    });

    res.json({ message: 'Dispatched successfully', provider_id: providerIdStr });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Internal API to dispatch multiple bookings to nearby providers
// @route   POST /api/providers/internal/dispatch-batch
// @access  Internal
export const dispatchBatchToProviders = async (req: Request, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const { bookings, address } = req.body;

    if (!bookings || !Array.isArray(bookings) || bookings.length === 0 || !address) {
      res.status(400).json({ message: 'Bookings array and address required' });
      return;
    }

    // ── The dispatch point ─────────────────────────────────────────────────
    // The batch carries ONE address (the booking-service groups the batch by
    // `address_id` before calling this endpoint), so the same resolver and the
    // same 422 path apply to the whole batch.
    const resolvedCoords = resolveAddressCoordinates(address);
    if (!resolvedCoords.ok) {
      console.warn(
        `[DISPATCH] ⛔ Refusing batch dispatch: ${resolvedCoords.code} — ${resolvedCoords.message}`
      );
      res.status(422).json({
        error: DISPATCH_ADDRESS_COORDS_INVALID,
        code: resolvedCoords.code,
        message: resolvedCoords.message,
        booking_ids: (bookings as any[]).map((b) => String(b.id || b._id || b.booking_id)),
      });
      return;
    }

    const userLng = resolvedCoords.longitude;
    const userLat = resolvedCoords.latitude;

    const dispatchConfig = await getDispatchConfig();
    const timeoutSec = dispatchConfig.tier1Timeout || dispatchConfig.acceptanceSec || 90;

    // Resolve the global subscription-eligibility enforcement state ONCE for the
    // whole batch, so every booking and every tier sees the same value.
    const enforcementState = await getSubscriptionEnforcementState();

    const results = [];

    for (const booking of bookings) {
      const subserviceIdStr = String(booking.subservice_id);
      const bookingIdStr = String(booking.id || booking._id || booking.booking_id);

      if (booking.provider_search_expires_at &&
          new Date(booking.provider_search_expires_at) <= new Date()) {
        results.push({ booking_id: bookingIdStr, provider_id: null });
        continue;
      }

      // Exclude already-offered providers for this booking
      const existingReqsRes = await db.query(
        `SELECT provider_id FROM provider.job_requests WHERE booking_id::text = $1`,
        [bookingIdStr]
      );
      const alreadyOfferedIds = new Set(existingReqsRes.rows.map((r: any) => String(r.provider_id)));

      // Fetch providers registered for this subservice
      const providerServicesRes = await db.query(
        `SELECT ps.id, ps.provider_id
         FROM provider.provider_services ps
         INNER JOIN provider.provider_service_subservices pss ON pss.provider_service_id = ps.id
         WHERE (pss.subservice_id = public.try_uuid($1))
           AND ps.is_active = TRUE`,
        [subserviceIdStr]
      );
      let providerServices = providerServicesRes.rows;
      if (alreadyOfferedIds.size > 0) {
        providerServices = providerServices.filter((ps: any) => !alreadyOfferedIds.has(String(ps.provider_id)));
      }
      const qualifiedIds = providerServices.map((ps: any) => String(ps.provider_id));

      // Lead fee config: resolve subservice -> service -> category_id
      const feeRes = await db.query(
        `SELECT fee_amount FROM provider.lead_fee_configs 
         WHERE category_id = (
           SELECT s.category_id FROM catalog.subservices ss 
           JOIN catalog.services s ON s.id = ss.service_id 
           WHERE ss.id = public.try_uuid($1) LIMIT 1
         )
         OR category_id = public.try_uuid($1)
         OR category_id IS NULL
         ORDER BY (category_id IS NOT NULL) DESC
         LIMIT 1`,
        [subserviceIdStr]
      );
      const leadFee = feeRes.rows[0] ? Number(feeRes.rows[0].fee_amount) : 100;

      let bestProvider: any = null;

      // ── TIER 1: Online + Verified + Not Busy + GPS within 30km ─────────────────
      try {
        const candidates = await ProviderRepository.findNearby({
          latitude: userLat,
          longitude: userLng,
          radiusMeters: 30000,
          subserviceId: subserviceIdStr,
          onlyAvailable: true
        });

        const eligibleTier1 = candidates.filter(p => {
          if (alreadyOfferedIds.has(String(p.id))) return false;
          return passesWalletEligibility(p, leadFee, enforcementState);
        });

        if (eligibleTier1.length > 0) {
          const available = await filterConflictingProviders(eligibleTier1, booking.scheduled_at, booking.booking_time);
          if (available.length > 0) {
            const activeSet = await resolveActiveUserIds(available);
            bestProvider = await selectBestCandidate(available, dispatchConfig, activeSet);
          }
        }
      } catch (e: any) {
        console.warn(`[DISPATCH BATCH] Tier 1 error: ${e.message}`);
      }

      // ── TIER 2: Verified (offline OK) + GPS within 30km ────────────────────────
      if (!bestProvider) {
        try {
          const candidates = await ProviderRepository.findNearby({
            latitude: userLat,
            longitude: userLng,
            radiusMeters: 30000,
            subserviceId: subserviceIdStr,
            onlyAvailable: false
          });

          const eligibleTier2 = candidates.filter(p => {
            if (alreadyOfferedIds.has(String(p.id))) return false;
            return passesWalletEligibility(p, leadFee, enforcementState);
          });

          if (eligibleTier2.length > 0) {
            const available = await filterConflictingProviders(eligibleTier2, booking.scheduled_at, booking.booking_time);
            if (available.length > 0) {
              const activeSet = await resolveActiveUserIds(available);
              bestProvider = await selectBestCandidate(available, dispatchConfig, activeSet);
            }
          }
        } catch (e: any) {
          console.warn(`[DISPATCH BATCH] Tier 2 error: ${e.message}`);
        }
      }

      // ── TIER 3: Any verified provider for this subservice (fallback) ───────────
      if (!bestProvider && qualifiedIds.length > 0) {
        try {
          const withDistance = await hasLiveLocationColumn(db);
          const t3Res = await db.query(
            buildTier3Query(withDistance),
            withDistance ? [qualifiedIds, userLng, userLat] : [qualifiedIds]
          );
          const t3Matches = t3Res.rows.map(r => ({ ...r, id: String(r.id), _id: String(r.id) }));
          const filteredT3 = t3Matches.filter(p => !alreadyOfferedIds.has(String(p.id)));

          if (filteredT3.length > 0) {
            const available = await filterConflictingProviders(filteredT3, booking.scheduled_at, booking.booking_time);
            if (available.length > 0) {
              const activeSet = await resolveActiveUserIds(available);
              bestProvider = await selectBestCandidate(available, dispatchConfig, activeSet);
            }
          }
        } catch (e: any) {
          console.warn(`[DISPATCH BATCH] Tier 3 error: ${e.message}`);
        }
      }

      if (bestProvider) {
        const providerIdStr = String(bestProvider.id || bestProvider._id);
        const expiresAt = booking.provider_search_expires_at
          ? calcJobRequestExpiry(new Date(booking.provider_search_expires_at), timeoutSec)
          : new Date(Date.now() + timeoutSec * 1000);

        let jobRequest = await JobRequestRepository.findByBookingAndProvider(bookingIdStr, providerIdStr);
        if (!jobRequest) {
          jobRequest = await JobRequestRepository.create({
            bookingId: bookingIdStr,
            providerId: providerIdStr,
            status: 'pending',
            expiresAt: expiresAt
          });

          try {
            await WalletRepository.recordTransaction({
              providerId: providerIdStr,
              type: 'hold',
              amount: leadFee,
              referenceType: 'booking_batch_lead_fee',
              referenceId: bookingIdStr,
              description: `Hold lead fee for booking batch dispatch #${booking.booking_id || bookingIdStr}`
            });
          } catch (err: any) {
            console.warn(`[DISPATCH BATCH] Hold error: ${err.message}`);
          }
        }

        emitToUser(String(bestProvider.user_id), 'booking_assigned', {
          request_id: jobRequest.id,
          booking_id: bookingIdStr,
          display_id: booking.booking_id,
          service_name: booking.variant_name || 'New Service Request',
          amount: booking.payable_amount,
          location: {
            address: address?.address_line || '',
            city: address?.city || '',
            pincode: address?.pincode || '',
            distance: bestProvider.distance ? (bestProvider.distance / 1000).toFixed(1) + ' km' : 'Nearby'
          },
          scheduled_at: booking.scheduled_at,
          booking_time: booking.booking_time,
          expires_at: expiresAt
        });

        results.push({ booking_id: bookingIdStr, provider_id: providerIdStr });
      } else {
        results.push({ booking_id: bookingIdStr, provider_id: null });
      }
    }

    res.json({ message: 'Batch dispatched successfully', results });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Internal API to validate candidate provider availability for a multi-service timeline
// @route   POST /api/providers/internal/validate-multi-schedule
// @access  Internal / Public
export const validateMultiSchedule = async (req: Request, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const { subservice_ids, items } = req.body;

    if (!Array.isArray(subservice_ids) || subservice_ids.length === 0 || !Array.isArray(items) || items.length === 0) {
      res.status(400).json({ available: false, message: 'subservice_ids and items arrays are required' });
      return;
    }

    const uniqueSubserviceIds = [...new Set(subservice_ids.map(String))];

    // Find candidate providers offering ALL requested subservices
    const provRes = await db.query(
      `SELECT ps.provider_id, array_agg(pss.subservice_id::text) AS subs
       FROM provider.provider_services ps
       INNER JOIN provider.provider_service_subservices pss ON pss.provider_service_id = ps.id
       WHERE ps.is_active = TRUE
       GROUP BY ps.provider_id`,
      []
    );

    const capableProviderIds: string[] = [];
    for (const row of provRes.rows) {
      const subs = row.subs || [];
      const handlesAll = uniqueSubserviceIds.every(id => subs.includes(id));
      if (handlesAll) capableProviderIds.push(String(row.provider_id));
    }

    let candidateProviders: any[] = [];
    if (capableProviderIds.length > 0) {
      const cRes = await db.query(
        `SELECT id, user_id FROM provider.providers
         WHERE id::text = ANY($1)
           AND kyc_status = 'verified'
           AND status = 'active'
           AND deleted_at IS NULL
           AND dispatch_paused = FALSE`,
        [capableProviderIds]
      );
      candidateProviders = cRes.rows;
    } else {
      const cRes = await db.query(
        `SELECT id, user_id FROM provider.providers
         WHERE kyc_status = 'verified'
           AND status = 'active'
           AND deleted_at IS NULL
           AND dispatch_paused = FALSE
         LIMIT 20`
      );
      candidateProviders = cRes.rows;
    }

    if (candidateProviders.length === 0) {
      res.json({ available: false, candidate_count: 0, reason: 'No verified providers available in your service area.' });
      return;
    }

    // Configurable operating hours check from dispatch_settings
    let dispatchSetting: any = null;
    try {
      const sRes = await db.query('SELECT settings FROM provider.dispatch_settings LIMIT 1');
      dispatchSetting = sRes.rows[0]?.settings ?? null;
    } catch (_) {}

    const operatingEndHour = Number(dispatchSetting?.operatingEndHour) || 20;

    for (const item of items) {
      const itemStart = parseBookingStart(item.scheduled_at, item.booking_time);
      const duration = Number(item.duration_minutes) || 60;
      const itemEnd = new Date(itemStart.getTime() + duration * 60 * 1000);

      if (itemEnd.getHours() > operatingEndHour || (itemEnd.getHours() === operatingEndHour && itemEnd.getMinutes() > 0)) {
        res.json({
          available: false,
          candidate_count: 0,
          reason: `Service timeline exceeds daily operating hours (${operatingEndHour}:00). Please select an earlier start time.`
        });
        return;
      }
    }

    let qualifyingProvidersCount = 0;

    for (const provider of candidateProviders) {
      let providerFitsAll = true;

      for (const item of items) {
        const itemStart = parseBookingStart(item.scheduled_at, item.booking_time);
        const duration = Number(item.duration_minutes) || 60;
        const travelMinutes = Number(item.travel_minutes) || 15;
        const buffers = await scheduleEngine.resolveBuffers(item.subservice_id);

        const fit = await scheduleEngine.canBookingFit(
          String(provider.id),
          itemStart,
          duration,
          travelMinutes,
          buffers
        );

        if (!fit.fits) {
          providerFitsAll = false;
          break;
        }
      }

      if (providerFitsAll) {
        qualifyingProvidersCount++;
      }
    }

    if (qualifyingProvidersCount > 0) {
      res.json({ available: true, candidate_count: qualifyingProvidersCount });
    } else {
      res.json({
        available: false,
        candidate_count: 0,
        reason: 'Providers in your area are busy during the requested time window.'
      });
    }
  } catch (error: any) {
    res.status(500).json({ available: false, message: error.message });
  }
};

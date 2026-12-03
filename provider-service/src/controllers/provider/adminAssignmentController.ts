import { Request, Response } from 'express';
import { getDb } from '../../config/db';
import { ProviderRepository } from '../../repositories/providerRepository';
import { filterConflictingProviders } from '../dispatchController';
import { getDispatchConfig } from '../../utils/dispatchExpiry';
import { rankCandidates } from '../../services/dispatch/candidateRanking';

/**
 * Admin direct-assignment support (internal, service-to-service).
 *
 * These endpoints power the admin "Assign partner" picker and the server-side
 * eligibility gate the booking-service admin assign/reassign routes call before
 * reusing the normal assignment path. They deliberately reuse the SAME
 * primitives as auto-dispatch (ProviderRepository.findNearby +
 * filterConflictingProviders) so "eligible for admin assign" and "eligible for
 * dispatch" never drift apart.
 */

const DEFAULT_RADIUS_METERS = Number(process.env.DISPATCH_RADIUS_METERS) || 30000;

interface EligibilityReason { code: string; message: string; }

async function loadProviderForAssign(ref: string, lat: number, lng: number, subserviceId: string) {
  const db = getDb();
  const res = await db.query(
    `SELECT p.id::text AS id, p.user_id::text AS user_id, p.status, p.availability_status,
            p.is_online, p.is_busy, p.kyc_status, p.onboarding_status, p.deleted_at,
            p.is_dispatch_blocked_by_cod, p.cod_block_reason, p.average_rating,
            p.wallet_balance, p.reserved_balance, p.credit_limit, p.is_wallet_blocked, p.subscription_type,
            p.dispatch_paused,
            ST_Distance(p.live_location, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography)::int AS distance_meters,
            EXISTS (
              SELECT 1 FROM provider.provider_services ps
              INNER JOIN provider.provider_service_subservices pss ON pss.provider_service_id = ps.id
              WHERE ps.provider_id = p.id AND ps.is_active = TRUE
                AND pss.subservice_id = public.try_uuid($4)
            ) AS offers_service
     FROM provider.providers p
     WHERE (p.id = public.try_uuid($3) OR p.user_id = public.try_uuid($3) OR p.legacy_mongo_id = $3)
     LIMIT 1`,
    [lng, lat, String(ref), String(subserviceId)]
  );
  return res.rows[0] || null;
}

/**
 * POST /api/providers/internal/assign-eligibility
 * Body: { providerId, subserviceId, latitude, longitude, scheduledAt, bookingTime, excludeBookingId? }
 * Returns an eligibility verdict with per-check reasons so the admin UI can
 * explain why a partner cannot take the job (unless an override is used).
 */
export const checkAssignEligibility = async (req: Request, res: Response): Promise<void> => {
  try {
    const { providerId, subserviceId, latitude, longitude, scheduledAt, bookingTime, excludeBookingId } = req.body;
    if (!providerId || !subserviceId || latitude == null || longitude == null) {
      res.status(400).json({ message: 'providerId, subserviceId, latitude, longitude are required' });
      return;
    }

    const p = await loadProviderForAssign(String(providerId), Number(latitude), Number(longitude), String(subserviceId));
    if (!p) {
      res.json({ eligible: false, reasons: [{ code: 'PROVIDER_NOT_FOUND', message: 'No provider account matches that reference.' }] });
      return;
    }

    const reasons: EligibilityReason[] = [];

    if (p.deleted_at) reasons.push({ code: 'PROVIDER_DELETED', message: 'Provider account has been deleted.' });
    // Match buildAccountState precedence: suspended before blocked
    if (p.status === 'suspended') reasons.push({ code: 'PROVIDER_SUSPENDED', message: 'Provider is suspended.' });
    else if (p.status === 'blocked') reasons.push({ code: 'PROVIDER_BLOCKED', message: 'Provider is blocked.' });

    if (p.kyc_status !== 'verified' || p.onboarding_status !== 'APPROVED') {
      reasons.push({ code: 'NOT_APPROVED', message: `Provider is not approved (kyc=${p.kyc_status}, onboarding=${p.onboarding_status}).` });
    }

    if (!p.offers_service) reasons.push({ code: 'SERVICE_NOT_OFFERED', message: 'Provider does not offer the booked service.' });

    if (p.distance_meters == null) {
      reasons.push({ code: 'LOCATION_UNKNOWN', message: 'Provider has no recent location to confirm the service area.' });
    } else if (p.distance_meters > DEFAULT_RADIUS_METERS) {
      reasons.push({ code: 'OUT_OF_AREA', message: `Provider is ${(p.distance_meters / 1000).toFixed(1)} km away — outside the ${(DEFAULT_RADIUS_METERS / 1000).toFixed(0)} km service area.` });
    }

    if (p.is_dispatch_blocked_by_cod && p.cod_block_reason === 'cod_overdue') {
      reasons.push({ code: 'COD_OVERDUE', message: 'Provider is blocked from dispatch for overdue COD dues.' });
    }

    // Per-partner dispatch pause (migration 089). This is a SOFT reason on
    // purpose: automatic dispatch already excludes a paused partner in every
    // tier, so this only surfaces in the admin picker / eligibility verdict.
    // A super admin can still force-assign with the documented
    // bookings.assign_override permission, and that override is audited.
    if (p.dispatch_paused) {
      reasons.push({ code: 'DISPATCH_PAUSED', message: 'Partner dispatch is paused by an admin — no new offers are sent until it is resumed.' });
    }

    // Time-slot overlap: reuse the exact dispatcher conflict filter
    if (scheduledAt) {
      const providerLike = {
        id: p.id, _id: p.id, user_id: p.user_id,
        availability_status: p.availability_status, is_busy: p.is_busy, is_online: p.is_online
      };
      const free = await filterConflictingProviders(
        [providerLike], scheduledAt, bookingTime, excludeBookingId ? String(excludeBookingId) : undefined, 15, String(subserviceId)
      );
      if (free.length === 0) {
        reasons.push({ code: 'TIME_CONFLICT', message: 'Provider already has an overlapping job in this time slot.' });
      }
    }

    res.json({
      eligible: reasons.length === 0,
      reasons,
      provider: {
        provider_id: p.id,
        user_id: p.user_id,
        status: p.status,
        availability_status: p.availability_status,
        is_online: p.is_online,
        distance_meters: p.distance_meters ?? null,
        rating: p.average_rating ?? null
      }
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

/**
 * POST /api/providers/internal/assign-candidates
 * Body: { subserviceId, latitude, longitude, scheduledAt, bookingTime }
 * Returns the ranked, genuinely-assignable partners for the booking so the admin
 * picker shows only valid options (distance + availability where available).
 *
 * The list is produced by the SAME scorer and the SAME ordering as automatic
 * dispatch (D18): `(score DESC, distance_meters ASC, provider_id ASC)`. The
 * admin picks manually, but the list they pick from is ranked identically to
 * the list dispatch picks from.
 *
 * A partner who has reached the daily booking limit is NOT hidden — it is
 * marked with `at_daily_limit` so the operator can see WHY an assignment would
 * be refused and reach for the explicit daily-limit override.
 */
export const getAssignCandidates = async (req: Request, res: Response): Promise<void> => {
  try {
    const { subserviceId, latitude, longitude, scheduledAt, bookingTime } = req.body;
    if (!subserviceId || latitude == null || longitude == null) {
      res.status(400).json({ message: 'subserviceId, latitude, longitude are required' });
      return;
    }

    // Verified + area + subservice. onlyAvailable=false so offline-but-assignable
    // partners still show; the conflict filter below drops genuinely busy ones.
    const candidates = await ProviderRepository.findNearby({
      latitude: Number(latitude),
      longitude: Number(longitude),
      radiusMeters: DEFAULT_RADIUS_METERS,
      subserviceId: String(subserviceId),
      onlyAvailable: false
    });

    const available = await filterConflictingProviders(
      candidates, scheduledAt, bookingTime, undefined, 15, String(subserviceId)
    );

    const config = await getDispatchConfig();
    const ids = available.map((p: any) => String(p.id ?? p._id ?? '')).filter(Boolean);
    const metrics = await ProviderRepository.getDispatchCandidateMetrics(ids);

    const ranked = rankCandidates(available, metrics, {
      rankingEnabled: config.dispatchRankingEnabled,
      weights: config.weights,
      priors: {
        ratingPriorMean: config.ratingPriorMean,
        ratingPriorStrength: config.ratingPriorStrength,
        acceptancePriorRate: config.acceptancePriorRate,
        acceptancePriorStrength: config.acceptancePriorStrength,
      },
      // The admin picker lists offline-but-assignable partners too, so the
      // active-user restriction of automatic dispatch is NOT applied here.
      activeUserIds: null,
      // The same New Partner Boost the automatic dispatch applies (D18).
      newPartnerBoost: config.newPartnerBoost ?? null,
    });

    const dailyLimit = config.dailyBookingLimit;

    res.json({
      daily_limit: dailyLimit,
      candidates: ranked.map((r: any) => ({
        provider_id: String(r.candidate.id ?? r.candidate._id),
        user_id: String(r.candidate.user_id),
        distance_km: Math.round(((r.candidate.distance_meters || 0) / 1000) * 10) / 10,
        availability_status: r.candidate.availability_status,
        is_online: r.candidate.is_online,
        rating: r.candidate.average_rating ?? null,
        // The dispatch score, so the admin sees WHY this partner is on top.
        score: Math.round(r.score * 100) / 100,
        quota_used_today: r.metrics.quotaUsedToday,
        daily_limit: dailyLimit,
        at_daily_limit: dailyLimit > 0 && r.metrics.quotaUsedToday >= dailyLimit,
      }))
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

import { getDb } from '../config/db';
import {
  DEFAULT_SUBSCRIPTION_ENFORCEMENT,
  normalizeEnforcementState,
  normalizeDispatchWeights,
  DEFAULT_DISPATCH_WEIGHTS,
  DEFAULT_DAILY_BOOKING_LIMIT,
  ratingPriorMean as DEFAULT_RATING_PRIOR_MEAN,
  ratingPriorStrength as DEFAULT_RATING_PRIOR_STRENGTH,
  acceptancePriorRate as DEFAULT_ACCEPTANCE_PRIOR_RATE,
  acceptancePriorStrength as DEFAULT_ACCEPTANCE_PRIOR_STRENGTH,
  normalizeNewPartnerBoost,
  type SubscriptionEnforcementState,
  type DispatchWeights,
  type NewPartnerBoostConfig,
} from '@bharatclap/shared';

/**
 * The global dispatch configuration.
 *
 * Everything the dispatch machinery needs to know about the daily quota and
 * the ranking lives here, so there is exactly ONE source of truth for these
 * values. The admin write path invalidates the cache, so a change takes
 * effect immediately instead of after the TTL.
 */
export interface DispatchConfig {
  acceptanceSec: number;
  maxAttempts: number;
  tier1Count: number;
  tier1Timeout: number;
  tier2Count: number;
  tier2Timeout: number;
  radiusExpansionKm: number;
  maxRadiusKm: number;
  /** Bookings a provider may be assigned per IST day (D5). */
  dailyBookingLimit: number;
  /** The global wallet-eligibility switch (kept here for convenience only —
   *  `getSubscriptionEnforcementState()` is the authoritative reader). */
  subscriptionEligibilityEnforcement: SubscriptionEnforcementState;
  /** Kill switch for the ranking (D13). */
  dispatchRankingEnabled: boolean;
  /** The scoring weights (D12). */
  weights: DispatchWeights;
  ratingPriorMean: number;
  ratingPriorStrength: number;
  acceptancePriorRate: number;
  acceptancePriorStrength: number;
  /**
   * The New Partner Boost configuration (the review-count bands and their
   * bonus points). Read from `settings.newPartnerBoost` and normalised, so a
   * malformed stored value can never produce a NaN score.
   */
  newPartnerBoost: NewPartnerBoostConfig;
}

let cached: DispatchConfig | null = null;
let cacheTime = 0;

/**
 * Coerce a stored setting to a number.
 *
 * A MISSING value (null / undefined / empty string) falls back to the
 * supplied default. `Number(null)` is 0 and `Number('')` is 0, so without
 * this guard a null setting would silently become 0 — and for
 * `dailyBookingLimit` a 0 means "no daily cap", which is the opposite of
 * the documented default.
 */
const toNumber = (value: unknown, fallback: number): number => {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};

export async function getDispatchConfig(): Promise<DispatchConfig> {
  if (cached && Date.now() - cacheTime < 60_000) return cached;
  let s: any = null;
  try {
    const res = await getDb().query('SELECT settings FROM provider.dispatch_settings LIMIT 1');
    s = res.rows[0]?.settings ?? null;
  } catch (_) {
    s = null;
  }

  cached = {
    acceptanceSec: s?.acceptanceTimeoutSeconds ?? 600,
    maxAttempts:   s?.maxRedispatchAttempts ?? 3,
    tier1Count:    s?.tier1ProviderCount ?? 5,
    tier1Timeout:  s?.tier1TimeoutSeconds ?? 90,
    tier2Count:    s?.tier2ProviderCount ?? 10,
    tier2Timeout:  s?.tier2TimeoutSeconds ?? 90,
    radiusExpansionKm: s?.radiusExpansionKm ?? 5,
    maxRadiusKm:   s?.maxDispatchRadiusKm ?? 30,
    // The daily quota. `maxJobsPerDay` was a dead knob with a conflicting
    // default; `dailyBookingLimit` is the one and only daily-limit concept.
    dailyBookingLimit: Math.max(
      0,
      toNumber(s?.dailyBookingLimit, DEFAULT_DAILY_BOOKING_LIMIT)
    ),
    subscriptionEligibilityEnforcement: normalizeEnforcementState(
      s?.subscriptionEligibilityEnforcement
    ),
    dispatchRankingEnabled:
      s?.dispatchRankingEnabled === undefined || s?.dispatchRankingEnabled === null
        ? true
        : s?.dispatchRankingEnabled !== false,
    weights: normalizeDispatchWeights({
      distanceWeight: s?.distanceWeight ?? DEFAULT_DISPATCH_WEIGHTS.distanceWeight,
      ratingWeight: s?.ratingWeight ?? DEFAULT_DISPATCH_WEIGHTS.ratingWeight,
      acceptanceRateWeight:
        s?.acceptanceRateWeight ?? DEFAULT_DISPATCH_WEIGHTS.acceptanceRateWeight,
      loadBalancingWeight:
        s?.loadBalancingWeight ?? DEFAULT_DISPATCH_WEIGHTS.loadBalancingWeight,
      reviewVolumeWeight: s?.reviewVolumeWeight ?? DEFAULT_DISPATCH_WEIGHTS.reviewVolumeWeight,
      recencyWeight: s?.recencyWeight ?? DEFAULT_DISPATCH_WEIGHTS.recencyWeight,
      priorityPackageWeight:
        s?.priorityPackageWeight ?? DEFAULT_DISPATCH_WEIGHTS.priorityPackageWeight,
    }),
    ratingPriorMean: toNumber(s?.ratingPriorMean, DEFAULT_RATING_PRIOR_MEAN),
    ratingPriorStrength: toNumber(s?.ratingPriorStrength, DEFAULT_RATING_PRIOR_STRENGTH),
    acceptancePriorRate: toNumber(s?.acceptancePriorRate, DEFAULT_ACCEPTANCE_PRIOR_RATE),
    acceptancePriorStrength: toNumber(
      s?.acceptancePriorStrength,
      DEFAULT_ACCEPTANCE_PRIOR_STRENGTH
    ),
    // The New Partner Boost. A missing key falls back to the documented
    // defaults (enabled, with the 0-4 / 5-9 / 10-19 bands).
    newPartnerBoost: normalizeNewPartnerBoost(s?.newPartnerBoost),
  };
  cacheTime = Date.now();
  return cached;
}

/**
 * Drop the cached dispatch configuration.
 *
 * Called by the admin write path so a new daily limit or a new weight takes
 * effect immediately rather than after the 60 second TTL.
 */
export function invalidateDispatchConfigCache(): void {
  cached = null;
  cacheTime = 0;
}

/**
 * Per-provider request expiry, capped at overall booking expiry.
 * Prevents individual request from outliving the booking.
 */
export function calcJobRequestExpiry(
  bookingSearchExpiresAt: Date,
  acceptanceTimeoutSec: number
): Date {
  const individual = new Date(Date.now() + acceptanceTimeoutSec * 1000);
  return individual < bookingSearchExpiresAt ? individual : bookingSearchExpiresAt;
}

// ── Subscription eligibility enforcement ─────────────────────────────────
//
// The global ACTIVE / PAUSED switch for the wallet-balance-vs-lead-fee gate.
//
// It is deliberately NOT served from getDispatchConfig(): that cache lives for
// 60 seconds, which is fine for tuning knobs but not for a switch an operator
// expects to take effect now. This reader uses its own 5 second TTL, and the
// admin write path invalidates it outright so the change applies immediately.
//
// NOTE: do not add this value to getDispatchConfig(). There must be exactly
// one source of truth for the enforcement state, and it is this one.
const ENFORCEMENT_CACHE_TTL_MS = 5_000;

let enforcementCache: { state: SubscriptionEnforcementState; cachedAt: number } | null = null;

/**
 * Current subscription eligibility enforcement state.
 *
 * Fails safe: if the settings row cannot be read, the strict behaviour
 * (ACTIVE) is kept. A transient read failure must never silently suspend
 * dispatch for every provider in the system.
 */
export async function getSubscriptionEnforcementState(): Promise<SubscriptionEnforcementState> {
  if (enforcementCache && Date.now() - enforcementCache.cachedAt < ENFORCEMENT_CACHE_TTL_MS) {
    return enforcementCache.state;
  }

  let state: SubscriptionEnforcementState = DEFAULT_SUBSCRIPTION_ENFORCEMENT;
  try {
    const res = await getDb().query(
      `SELECT settings->>'subscriptionEligibilityEnforcement' AS state
         FROM provider.dispatch_settings
        ORDER BY created_at ASC
        LIMIT 1`
    );
    state = normalizeEnforcementState(res.rows[0]?.state);
  } catch (err: any) {
    console.warn(
      `[DISPATCH CONFIG] Could not read subscription enforcement state: ${err?.message || err}`
    );
    state = DEFAULT_SUBSCRIPTION_ENFORCEMENT;
  }

  enforcementCache = { state, cachedAt: Date.now() };
  return state;
}

/**
 * Drop the cached enforcement state.
 *
 * Called by the admin write path so a Pause / Resume applies immediately
 * instead of after the 5 second TTL.
 */
export function invalidateSubscriptionEnforcementCache(): void {
  enforcementCache = null;
}

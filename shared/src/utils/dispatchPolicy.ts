/**
 * Dispatch policy primitives shared by the services that take part in provider
 * dispatch (currently provider-service, and booking-service for the
 * authoritative assignment transaction).
 *
 * This module is deliberately PURE — no database, no clock, no environment.
 * Both services import it so the dispatch rules cannot drift apart.
 *
 * ── Subscription eligibility enforcement ──────────────────────────────────
 * The global switch that decides whether a provider's wallet must be able to
 * cover the lead fee before they are offered a job.
 *
 *   ACTIVE  — enforcement on. A provider whose available balance is below the
 *             lead fee is skipped by automatic dispatch.
 *   PAUSED  — enforcement off. The balance-vs-lead-fee gate is skipped.
 *
 * Two things PAUSED deliberately does NOT do:
 *   1. It does not touch wallet accounting. Holds, deductions, releases and
 *      the lead-fee recovery outbox keep running exactly as before; a paused
 *      provider may go negative, which is expected.
 *   2. It does not lift an account-level freeze. `is_wallet_blocked` (fraud /
 *      COD suspension) and the negative-balance accept guard stay enforced —
 *      those are account locks, not subscription eligibility.
 */

/** Canonical values of the subscription eligibility enforcement switch. */
export const SUBSCRIPTION_ENFORCEMENT = {
  ACTIVE: 'ACTIVE',
  PAUSED: 'PAUSED',
} as const;

export type SubscriptionEnforcementState =
  (typeof SUBSCRIPTION_ENFORCEMENT)[keyof typeof SUBSCRIPTION_ENFORCEMENT];

/** The state a system with no stored setting (or an unreadable one) runs in. */
export const DEFAULT_SUBSCRIPTION_ENFORCEMENT: SubscriptionEnforcementState =
  SUBSCRIPTION_ENFORCEMENT.ACTIVE;

/**
 * Coerce anything read from the database (or from an HTTP body) into a known
 * enforcement state. Unknown / missing values fall back to ACTIVE so a typo
 * can never silently suspend dispatch for every provider.
 */
export function normalizeEnforcementState(value: unknown): SubscriptionEnforcementState {
  if (typeof value !== 'string') return DEFAULT_SUBSCRIPTION_ENFORCEMENT;
  const normalized = value.trim().toUpperCase();
  if (normalized === SUBSCRIPTION_ENFORCEMENT.PAUSED) {
    return SUBSCRIPTION_ENFORCEMENT.PAUSED;
  }
  return SUBSCRIPTION_ENFORCEMENT.ACTIVE;
}

/**
 * The subset of a provider row the wallet eligibility gate needs.
 * Numeric columns come back from PostgreSQL as strings, so they are typed
 * loosely and coerced here.
 */
export interface WalletEligibilityProvider {
  wallet_balance?: number | string | null;
  reserved_balance?: number | string | null;
  credit_limit?: number | string | null;
  subscription_type?: string | null;
  is_wallet_blocked?: boolean | null;
}

/** Coerce a NUMERIC column (string | number | null) to a number, null → 0. */
function toNumber(value: number | string | null | undefined): number {
  if (value === null || value === undefined) return 0;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

/**
 * The wallet/lead-fee eligibility gate used by automatic dispatch.
 *
 * This is the single implementation of the rule; every dispatch tier in every
 * dispatch path calls it, so the pause switch cannot apply to one path and
 * miss another.
 *
 * Order matters:
 *   1. An account-level freeze always disqualifies the provider, in both
 *      states. This mirrors the existing behaviour, where `is_wallet_blocked`
 *      was checked before the balance comparison and free_access did NOT
 *      exempt a wallet-blocked provider from it.
 *   2. Only then does the enforcement state decide whether the balance gate
 *      applies.
 */
export function passesWalletEligibility(
  provider: WalletEligibilityProvider,
  leadFee: number,
  state: SubscriptionEnforcementState = DEFAULT_SUBSCRIPTION_ENFORCEMENT
): boolean {
  // Account-level freeze (fraud / COD suspension / admin block). Never bypassed
  // by the dispatch pause switch.
  if (provider.is_wallet_blocked) return false;

  // Enforcement paused: the insufficient-balance / lead-fee gate is skipped.
  // Wallet accounting is untouched — see the module header.
  if (state === SUBSCRIPTION_ENFORCEMENT.PAUSED) return true;

  const availableBalance =
    toNumber(provider.wallet_balance) -
    toNumber(provider.reserved_balance) +
    toNumber(provider.credit_limit);

  return availableBalance >= leadFee || provider.subscription_type === 'free_access';
}

// ─────────────────────────────────────────────────────────────────────────
// ── Daily booking quota (D6 / D7 / D16 / D19 / D20) ───────────────────────
// ─────────────────────────────────────────────────────────────────────────
//
// The quota is "how many bookings has this provider been ASSIGNED today".
//
// The counting source is the append-only `booking.assignment_history` ledger
// (NOT `booking.bookings`, which six different un-assign / cancel / expire
// paths mutate). A booking that was assigned and later cancelled still counts —
// cancelling must not release the slot.
//
// The day boundary is the IST calendar day, computed by the DATABASE clock so
// the provider-service candidate filter and the booking-service authoritative
// gate can never disagree about which day it is.

/** The canonical timezone every dispatch quota window is expressed in. */
export const QUOTA_TIMEZONE = 'Asia/Kolkata';

/** Default number of bookings a provider may be assigned per IST day. */
export const DEFAULT_DAILY_BOOKING_LIMIT = 5;

/**
 * The start of the current IST day, as an absolute instant.
 *
 *   ((NOW() AT TIME ZONE 'Asia/Kolkata')::date)::timestamp AT TIME ZONE 'Asia/Kolkata'
 *
 * `NOW()` is the DATABASE clock — never the Node process clock — so the two
 * services agree on the day boundary even when one of them runs on a machine
 * with a skewed local clock.
 */
export const IST_DAY_START_SQL =
  `((NOW() AT TIME ZONE '${QUOTA_TIMEZONE}')::date)::timestamp AT TIME ZONE '${QUOTA_TIMEZONE}'`;

/** The end of the current IST day (exclusive) — tomorrow 00:00 IST. */
export const IST_DAY_END_SQL = `(${IST_DAY_START_SQL} + INTERVAL '1 day')`;

/** A SQL fragment together with the values it expects. */
export interface SqlFragment {
  text: string;
  values: any[];
}

/**
 * The `win` CTE every quota / ranking query is built on.
 *
 * One builder, used byte-identically by the provider-service candidate filter
 * and the booking-service assignment transaction.
 */
export function buildDailyQuotaWindowSql(): SqlFragment {
  return {
    text: `WITH win AS (
  SELECT ${IST_DAY_START_SQL} AS day_start,
         ${IST_DAY_END_SQL}   AS day_end
)`,
    values: [],
  };
}

/**
 * The authoritative "how many bookings has this provider been assigned today"
 * count (D6 primary + D20 reconciliation).
 *
 *   term 1 — the append-only ledger `booking.assignment_history`
 *   term 2 — the reconciliation for assignment shapes that write no ledger row
 *            (the unrouted `adminActionController` / `applyDispatchWriteBack`
 *            shapes). The `NOT EXISTS` guard prevents double counting a
 *            booking that is already represented in the ledger.
 *
 * Both id spaces are supplied by the caller — the ledger stores the provider
 * DOC id, `booking.bookings.provider_id` stores the auth USER id — so the
 * query never guesses.
 *
 * `excludeBookingIdParam` names the booking that is currently being assigned.
 * It MUST be excluded: the assignment being made has already had its
 * `provider_id` / `accepted_at` written by the time the count runs, so
 * without the exclusion the reconciliation term would count the very
 * assignment that is being decided on. Callers that are not assigning a
 * booking pass a sentinel id that matches nothing.
 *
 * The count deliberately EXCLUDES the assignment currently being made: the
 * ledger row for it is written later, in the same transaction, so "counted"
 * means "committed".
 */
export function buildDailyQuotaCountSql(
  providerDocIdParam = '$1',
  providerUserIdParam = '$2',
  excludeBookingIdParam = '$3'
): SqlFragment {
  return {
    text: `${buildDailyQuotaWindowSql().text},
ledger AS (
  SELECT COUNT(*)::int AS used
    FROM booking.assignment_history h, win
   WHERE h.to_provider_id = ${providerDocIdParam}::uuid
     AND h.created_at >= win.day_start
     AND h.created_at <  win.day_end
),
recon AS (
  SELECT COUNT(*)::int AS used
    FROM booking.bookings b, win
   WHERE b.provider_id = ${providerUserIdParam}::uuid
     AND b.deleted_at IS NULL
     AND COALESCE(b.assigned_at, b.accepted_at) >= win.day_start
     AND COALESCE(b.assigned_at, b.accepted_at) <  win.day_end
     AND b.id <> ${excludeBookingIdParam}::uuid
     AND NOT EXISTS (SELECT 1 FROM booking.assignment_history h
                      WHERE h.booking_id = b.id
                        AND h.to_provider_id = ${providerDocIdParam}::uuid
                        AND h.created_at >= win.day_start
                        AND h.created_at <  win.day_end)
)
SELECT (SELECT used FROM ledger) + (SELECT used FROM recon) AS quota_used_today;`,
    values: [],
  };
}

/**
 * The transaction-scoped advisory lock key for the daily quota (D7).
 *
 * The key space is DISJOINT from the calendar provider lock:
 *   calendar : "<providerDocId>"
 *   quota    : "quota:<providerUserId>:<yyyy-mm-dd IST>"
 *
 * so the two lock families can never collide, and the quota bucket flips
 * exactly at IST midnight (no reset job is needed).
 */
export function buildQuotaAdvisoryLockKey(providerUserId: string, istDateKey: string): string {
  return `quota:${providerUserId}:${istDateKey}`;
}

/**
 * The SQL that reads the database clock's IST day key. Used to build the
 * advisory lock key without ever consulting the Node process clock.
 */
export const IST_DATE_KEY_SQL = `SELECT (NOW() AT TIME ZONE '${QUOTA_TIMEZONE}')::date::text AS d`;

// ─────────────────────────────────────────────────────────────────────────
// ── Ranking (D9 / D10 / D11 / D12 / D18) ─────────────────────────────────
// ─────────────────────────────────────────────────────────────────────────

/**
 * The dispatch score weights. They sum to 100.
 *
 * The five required signals (distance, rating, acceptance rate, load
 * balancing, review volume) carry 90 % of the score.
 */
export interface DispatchWeights {
  distanceWeight: number;
  ratingWeight: number;
  acceptanceRateWeight: number;
  loadBalancingWeight: number;
  reviewVolumeWeight: number;
  recencyWeight: number;
  priorityPackageWeight: number;
}

/** The default weight set (D12). */
export const DEFAULT_DISPATCH_WEIGHTS: DispatchWeights = {
  distanceWeight: 30,
  ratingWeight: 25,
  acceptanceRateWeight: 20,
  loadBalancingWeight: 10,
  reviewVolumeWeight: 5,
  recencyWeight: 5,
  priorityPackageWeight: 5,
};

/** Bayesian prior for the rating signal (D9). */
export const ratingPriorMean = 4.0;
/** Bayesian prior strength (number of "virtual reviews") for the rating signal. */
export const ratingPriorStrength = 10;
/** Bayesian prior rate for the acceptance-rate signal (D10). */
export const acceptancePriorRate = 0.70;
/** Bayesian prior strength (number of "virtual decisions") for the acceptance signal. */
export const acceptancePriorStrength = 10;
/** How far back the acceptance-rate window reaches (D10). */
export const acceptanceWindowDays = 30;
/** The number of genuine reviews that counts as "full marks" for review volume. */
export const reviewVolumeFullScoreCount = 25;

/**
 * Coerce a stored / posted weight object into a usable weight set. Unknown or
 * missing weights fall back to the default so a half-written settings row can
 * never produce NaN scores.
 */
export function normalizeDispatchWeights(raw: unknown): DispatchWeights {
  const source = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const pick = (key: keyof DispatchWeights): number => {
    const value = Number(source[key]);
    return Number.isFinite(value) ? value : DEFAULT_DISPATCH_WEIGHTS[key];
  };
  return {
    distanceWeight: pick('distanceWeight'),
    ratingWeight: pick('ratingWeight'),
    acceptanceRateWeight: pick('acceptanceRateWeight'),
    loadBalancingWeight: pick('loadBalancingWeight'),
    reviewVolumeWeight: pick('reviewVolumeWeight'),
    recencyWeight: pick('recencyWeight'),
    priorityPackageWeight: pick('priorityPackageWeight'),
  };
}

/**
 * Bayesian shrinkage of the provider rating (D9).
 *
 *   adjusted = (rating_sum + m * C) / (rating_count + m)
 *
 * `provider.providers.average_rating` CANNOT be used: it is forced to 4.50
 * while `rating_count < 5`, so every new provider looks identical. The raw
 * sum/count pair carries the real signal.
 */
export function adjustedRating(
  ratingSum: number | string | null | undefined,
  ratingCount: number | string | null | undefined,
  priorMean: number = ratingPriorMean,
  priorStrength: number = ratingPriorStrength
): number {
  const sum = toNumber(ratingSum);
  const count = toNumber(ratingCount);
  const m = priorStrength;
  return (sum + m * priorMean) / (count + m);
}

/**
 * Bayesian shrinkage of the acceptance rate (D10).
 *
 *   adjusted = (accepted + s * p0) / (decided + s)
 *
 * `decided` counts accepted + rejected + expired offers over the window;
 * `pending` (no decision yet) and `cancelled` (lost the race to another
 * partner) are excluded. Shrinkage keeps a partner with a single accepted
 * offer from scoring 100 %.
 */
export function adjustedAcceptanceRate(
  accepted: number | string | null | undefined,
  decided: number | string | null | undefined,
  priorRate: number = acceptancePriorRate,
  priorStrength: number = acceptancePriorStrength
): number {
  const a = toNumber(accepted);
  const d = toNumber(decided);
  const s = priorStrength;
  return (a + s * priorRate) / (d + s);
}

/**
 * Log-scaled review-volume score (D11).
 *
 * The count is the number of genuine completed-job reviews. Log scaling stops
 * a high-volume partner from dominating every other signal.
 */
export function reviewVolumeScore(
  genuineReviewCount: number | string | null | undefined,
  fullScoreCount: number = reviewVolumeFullScoreCount
): number {
  const count = toNumber(genuineReviewCount);
  if (count <= 0) return 0;
  const denominator = Math.log2(1 + fullScoreCount);
  if (denominator <= 0) return 100;
  return Math.min(100, (Math.log2(1 + count) / denominator) * 100);
}

/**
 * The workload / load-balancing score. Extended from the existing
 * "jobs today" term with the partner's active-job count.
 */
export function workloadScore(
  jobsToday: number | string | null | undefined,
  activeJobCount: number | string | null | undefined
): number {
  return Math.max(0, 100 - toNumber(jobsToday) * 10 - toNumber(activeJobCount) * 15);
}

// ─────────────────────────────────────────────────────────────────────────
// ── The New Partner Boost ─────────────────────────────────────────────────
// ─────────────────────────────────────────────────────────────────────────
//
// A partner who has just joined has no review history, so the Bayesian
// shrinkage puts them at the prior mean (4.00 / 70 %) and the log-scaled
// review volume at zero. On the D12 weight set that costs them roughly 20
// points against a partner with a few hundred good reviews, so a new partner
// rarely wins a dispatch even when they are the closest and the freshest.
//
// The boost adds a small, TEMPORARY bonus to the SCORE so a new partner gets
// a fair chance to be picked. It deliberately:
//
//   * never touches eligibility — KYC, GPS freshness, the service radius, the
//     daily booking quota, availability and the wallet gate are all applied
//     upstream of the picker and are untouched by this bonus;
//   * never bypasses the daily quota — the quota filter runs BEFORE the
//     ranking, so an at-limit partner is still dropped;
//   * is keyed on GENUINE completed-job reviews, not on the raw
//     `provider.providers.rating_count` accumulator, so a partner cannot
//     manufacture a boost by asking for reviews;
//   * disappears automatically with the D13 ranking kill switch, because the
//     bonus lives inside the score and the kill switch never computes a score.
//
// The bands are admin-configurable and stored in
// `provider.dispatch_settings.settings.newPartnerBoost`.

/** One band of the New Partner Boost. */
export interface NewPartnerBoostBand {
  /** Inclusive lower bound of the genuine-review count. */
  minReviews: number;
  /** Inclusive upper bound of the genuine-review count. */
  maxReviews: number;
  /** The bonus, in score points. */
  points: number;
}

/** The stored New Partner Boost configuration. */
export interface NewPartnerBoostConfig {
  /** When false the boost contributes nothing, whatever the bands say. */
  enabled: boolean;
  /** The bands, evaluated in order; the first matching band wins. */
  bands: NewPartnerBoostBand[];
}

/**
 * The default New Partner Boost.
 *
 *   0 – 4 genuine reviews : +8 points
 *   5 – 9 genuine reviews : +5 points
 *   10 – 19 genuine reviews: +2 points
 *   20 or more            : no boost
 */
export const DEFAULT_NEW_PARTNER_BOOST: NewPartnerBoostConfig = {
  enabled: true,
  bands: [
    { minReviews: 0, maxReviews: 4, points: 8 },
    { minReviews: 5, maxReviews: 9, points: 5 },
    { minReviews: 10, maxReviews: 19, points: 2 },
  ],
};

/**
 * Coerce a stored / posted New Partner Boost into a usable configuration.
 *
 * A malformed band is dropped rather than repaired, and an empty band list
 * falls back to the default, so a half-written settings row can never produce
 * NaN points or a boost that applies to every partner.
 */
export function normalizeNewPartnerBoost(raw: unknown): NewPartnerBoostConfig {
  const source = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;

  const enabled = source.enabled === undefined || source.enabled === null
    ? DEFAULT_NEW_PARTNER_BOOST.enabled
    : source.enabled !== false;

  const rawBands = Array.isArray(source.bands) ? source.bands : [];
  const bands: NewPartnerBoostBand[] = [];

  for (const band of rawBands) {
    if (!band || typeof band !== 'object') continue;
    const b = band as Record<string, unknown>;
    const min = Number(b.minReviews);
    const max = Number(b.maxReviews);
    const points = Number(b.points);
    if (!Number.isFinite(min) || !Number.isFinite(max) || !Number.isFinite(points)) continue;
    if (min < 0 || max < min) continue;
    if (points < 0) continue;
    bands.push({ minReviews: Math.floor(min), maxReviews: Math.floor(max), points });
  }

  return {
    enabled,
    bands: bands.length > 0 ? bands : DEFAULT_NEW_PARTNER_BOOST.bands,
  };
}

/**
 * The New Partner Boost for a partner with `genuineReviewCount` genuine
 * completed-job reviews.
 *
 * Returns 0 when the boost is disabled, when the partner is outside every
 * band, or when the configuration carries no usable band.
 */
export function newPartnerBoostPoints(
  genuineReviewCount: number | string | null | undefined,
  config: NewPartnerBoostConfig | null | undefined
): number {
  if (!config || config.enabled === false) return 0;
  const bands = Array.isArray(config.bands) ? config.bands : [];
  if (bands.length === 0) return 0;

  const reviews = toNumber(genuineReviewCount);
  if (reviews < 0) return 0;

  for (const band of bands) {
    if (reviews >= band.minReviews && reviews <= band.maxReviews) {
      return Number.isFinite(band.points) ? band.points : 0;
    }
  }
  return 0;
}

/**
 * The grouped metrics query used by the provider-service candidate filter and
 * by the admin candidate picker (C4.1 / C5.2).
 *
 * One query returns, per provider:
 *   quota_used_today     — the daily booking quota usage (ledger + reconciliation)
 *   jobs_today           — bookings assigned to them today
 *   active_job_count     — bookings they are currently working
 *   accepted_count       — accepted offers in the acceptance window
 *   declined_count       — rejected + expired offers in the acceptance window
 *   genuine_review_count — completed-job reviews
 *   rating_sum / rating_count — the raw rating signal for the Bayesian shrink
 */
export function buildDispatchMetricsSql(
  providerDocIdsParam = '$1',
  acceptanceWindowDaysParam = '$2'
): SqlFragment {
  return {
    text: `${buildDailyQuotaWindowSql().text},
ledger AS (
  SELECT h.to_provider_id AS provider_doc_id, COUNT(*)::int AS used
    FROM booking.assignment_history h, win
   WHERE h.created_at >= win.day_start AND h.created_at < win.day_end
   GROUP BY h.to_provider_id
),
recon AS (
  SELECT b.provider_id AS user_id, COUNT(*)::int AS used
    FROM booking.bookings b
    JOIN provider.providers p ON p.user_id = b.provider_id
    CROSS JOIN win
   WHERE b.deleted_at IS NULL
     AND COALESCE(b.assigned_at, b.accepted_at) >= win.day_start
     AND COALESCE(b.assigned_at, b.accepted_at) <  win.day_end
     AND NOT EXISTS (SELECT 1 FROM booking.assignment_history h
                      WHERE h.booking_id = b.id
                        AND h.to_provider_id = p.id
                        AND h.created_at >= win.day_start
                        AND h.created_at <  win.day_end)
   GROUP BY b.provider_id
),
today_jobs AS (
  SELECT b.provider_id AS user_id, COUNT(*)::int AS jobs_today
    FROM booking.bookings b, win
   WHERE b.deleted_at IS NULL
     AND COALESCE(b.assigned_at, b.accepted_at) >= win.day_start
     AND COALESCE(b.assigned_at, b.accepted_at) <  win.day_end
   GROUP BY b.provider_id
),
active_jobs AS (
  SELECT b.provider_id AS user_id, COUNT(*)::int AS active_job_count
    FROM booking.bookings b
   WHERE b.deleted_at IS NULL
     AND b.provider_id IS NOT NULL
     AND b.status IN ('assigned','provider_accepted','accepted','confirmed','ready_confirmed',
                       'on_the_way','arrived','reached','otp_verified','in_progress',
                       'waiting_start_otp')
   GROUP BY b.provider_id
),
decided AS (
  SELECT jr.provider_id AS provider_doc_id,
         COUNT(*) FILTER (WHERE jr.status = 'accepted')::int AS accepted_count,
         COUNT(*) FILTER (WHERE jr.status IN ('rejected','expired'))::int AS declined_count
    FROM provider.job_requests jr
   WHERE jr.created_at >= (NOW() - (${acceptanceWindowDaysParam}::int * INTERVAL '1 day'))
     AND jr.status IN ('accepted','rejected','expired')
   GROUP BY jr.provider_id
),
genuine_reviews AS (
  -- COUNT(DISTINCT r.booking_id): the booking.reviews.booking_id column is
  -- UNIQUE, so a booking can carry at most one review row. Counting the
  -- DISTINCT booking makes that guarantee explicit and independent of the
  -- unique constraint — a duplicate review can never inflate the count (and
  -- therefore the review volume score and the New Partner Boost) even if the
  -- constraint is ever relaxed.
  SELECT p.id AS provider_doc_id, COUNT(DISTINCT r.booking_id)::int AS genuine_review_count
    FROM booking.reviews r
    JOIN booking.bookings b ON b.id = r.booking_id
    JOIN provider.providers p
      ON (p.id = public.try_uuid(r.provider_id::text) OR p.user_id = public.try_uuid(r.provider_id::text))
   WHERE b.deleted_at IS NULL
     AND b.status IN ('completed','service_completed')
   GROUP BY p.id
),
priority AS (
  SELECT o.provider_id AS provider_doc_id, TRUE AS has_priority_package
    FROM provider.lead_package_orders o
    JOIN provider.lead_packages lp ON lp.id = o.package_id
   WHERE o.status = 'active'
     AND lp.has_priority_dispatch = TRUE
   GROUP BY o.provider_id
)
SELECT p.id::text      AS provider_doc_id,
       p.user_id::text AS user_id,
       COALESCE(l.used, 0) + COALESCE(rc.used, 0) AS quota_used_today,
       COALESCE(t.jobs_today, 0)       AS jobs_today,
       COALESCE(aj.active_job_count, 0) AS active_job_count,
       COALESCE(d.accepted_count, 0)   AS accepted_count,
       COALESCE(d.declined_count, 0)   AS declined_count,
       COALESCE(gr.genuine_review_count, 0) AS genuine_review_count,
       COALESCE(p.rating_sum, 0)       AS rating_sum,
       COALESCE(p.rating_count, 0)     AS rating_count,
       COALESCE(pr.has_priority_package, FALSE) AS has_priority_package
  FROM provider.providers p
  LEFT JOIN ledger l           ON l.provider_doc_id = p.id
  LEFT JOIN recon rc           ON rc.user_id = p.user_id
  LEFT JOIN today_jobs t       ON t.user_id = p.user_id
  LEFT JOIN active_jobs aj     ON aj.user_id = p.user_id
  LEFT JOIN decided d          ON d.provider_doc_id = p.id
  LEFT JOIN genuine_reviews gr ON gr.provider_doc_id = p.id
  LEFT JOIN priority pr        ON pr.provider_doc_id = p.id
 WHERE p.id = ANY(${providerDocIdsParam}::uuid[])`,
    values: [],
  };
}

/**
 * The shared candidate picker.
 *
 * All three dispatch entry points — P1 (batch dispatch), P2 (single dispatch)
 * and P3 (the admin candidate picker) — rank their candidates through this
 * module, so the three paths cannot drift apart (D18).
 *
 * Before this module existed:
 *   * P1 picked `available[0]` (pure database order),
 *   * P2 picked `available.find(c => activeUser) ?? available[0]`,
 *   * Tier 3 had no ORDER BY at all and forced `distance_meters = 0`.
 *
 * Now every path ranks by `(score DESC, distance_meters ASC, provider_id ASC)`
 * — deterministic, and identical across the three paths.
 */
import {
  dispatchScoringEngine,
  newPartnerBoostPoints,
  type DispatchPriors,
  type DispatchWeights,
  type NewPartnerBoostConfig,
} from './DispatchScoringEngine';

/** The per-provider metrics the scorer needs. */
export interface DispatchCandidateMetrics {
  /** Bookings assigned to this partner today (the daily quota usage). */
  quotaUsedToday: number;
  /** Bookings assigned to this partner today (workload signal). */
  jobsToday: number;
  /** Bookings this partner is currently working on. */
  activeJobCount: number;
  /** Accepted offers inside the acceptance window. */
  acceptedCount: number;
  /** Rejected + expired offers inside the acceptance window. */
  declinedCount: number;
  /** Genuine completed-job reviews. */
  genuineReviewCount: number;
  /** provider.providers.rating_sum — the raw rating signal. */
  ratingSum: number;
  /** provider.providers.rating_count — the raw rating signal. */
  ratingCount: number;
  /** The partner holds an active priority-dispatch lead package. */
  hasPriorityPackage: boolean;
}

/** A candidate as the picker sees it. */
export interface RankableCandidate {
  id?: any;
  _id?: any;
  user_id?: any;
  distance_meters?: number | null;
  [key: string]: any;
}

export interface RankedCandidate<T extends RankableCandidate> {
  candidate: T;
  score: number;
  metrics: DispatchCandidateMetrics;
}

export interface PickBestCandidateOptions {
  /** The `dispatchRankingEnabled` kill switch (D13). */
  rankingEnabled: boolean;
  /** The scoring weights. */
  weights: DispatchWeights;
  /** The Bayesian priors. */
  priors?: DispatchPriors;
  /**
   * The auth user ids whose account is active. When at least one candidate is
   * active, only the active ones are ranked — that preserves today's
   * `find(active) ?? [0]` rule, but applied BEFORE the ranking instead of
   * after it.
   */
  activeUserIds?: Set<string> | null;
  /**
   * The New Partner Boost configuration (the bands stored in
   * `provider.dispatch_settings.settings.newPartnerBoost`).
   *
   * When it is absent the boost contributes nothing, so an installation that
   * has not seeded the setting keeps the previous ranking behaviour.
   */
  newPartnerBoost?: NewPartnerBoostConfig | null;
}

const EMPTY_METRICS: DispatchCandidateMetrics = {
  quotaUsedToday: 0,
  jobsToday: 0,
  activeJobCount: 0,
  acceptedCount: 0,
  declinedCount: 0,
  genuineReviewCount: 0,
  ratingSum: 0,
  ratingCount: 0,
  hasPriorityPackage: false,
};

/** The provider doc id of a candidate — the key of the metrics map. */
export const providerKey = (candidate: RankableCandidate): string =>
  String(candidate?.id ?? candidate?._id ?? '');

/** The distance of a candidate in metres (0 when unknown). */
export const distanceOf = (candidate: RankableCandidate): number => {
  const raw = candidate?.distance_meters;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

/** The metrics of a candidate, or the neutral defaults when it has none. */
export const metricsOf = (
  candidate: RankableCandidate,
  metrics: Map<string, DispatchCandidateMetrics> | null | undefined
): DispatchCandidateMetrics => {
  if (!metrics) return EMPTY_METRICS;
  return metrics.get(providerKey(candidate)) || EMPTY_METRICS;
};

/**
 * Rank the candidates. The returned array is ordered best-first.
 */
export const rankCandidates = <T extends RankableCandidate>(
  candidates: T[],
  metrics: Map<string, DispatchCandidateMetrics> | null | undefined,
  options: PickBestCandidateOptions
): RankedCandidate<T>[] => {
  if (!Array.isArray(candidates) || candidates.length === 0) return [];

  // ── 1. Prefer the partners whose auth user is active ──────────────────────
  let pool = candidates;
  const activeUserIds = options.activeUserIds;
  if (activeUserIds && activeUserIds.size > 0) {
    const active = candidates.filter((c) => activeUserIds.has(String(c.user_id)));
    // Only restrict the pool when there IS an active partner — otherwise the
    // today's `?? [0]` fallback (offer it to anybody) is preserved.
    if (active.length > 0) pool = active;
  }

  // ── 2. The kill switch: today's distance-only pick ────────────────────────
  if (!options.rankingEnabled) {
    return pool
      .slice()
      .sort((a, b) => distanceOf(a) - distanceOf(b))
      .map((candidate) => ({
        candidate,
        score: 0,
        metrics: metricsOf(candidate, metrics),
      }));
  }

  // ── 3. Score every candidate and order deterministically ──────────────────
  return pool
    .map((candidate) => {
      const m = metricsOf(candidate, metrics);
      const score = dispatchScoringEngine.calculateScore(
        {
          distanceMeters: distanceOf(candidate),
          isPriorityPackage: m.hasPriorityPackage,
          jobsToday: m.jobsToday,
          activeJobCount: m.activeJobCount,
          ratingSum: m.ratingSum,
          ratingCount: m.ratingCount,
          genuineReviewCount: m.genuineReviewCount,
          acceptanceAccepted: m.acceptedCount,
          acceptanceDecided: m.acceptedCount + m.declinedCount,
          // The boost is keyed on the GENUINE completed-job review count, so a
          // duplicate review can never inflate it.
          newPartnerBoostPoints: newPartnerBoostPoints(m.genuineReviewCount, options.newPartnerBoost),
        },
        options.weights,
        options.priors
      );
      return { candidate, score, metrics: m };
    })
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const da = distanceOf(a.candidate);
      const db = distanceOf(b.candidate);
      if (da !== db) return da - db;
      // The explicit tie-breaker makes the pick deterministic.
      return providerKey(a.candidate).localeCompare(providerKey(b.candidate));
    });
};

/**
 * Pick the single best candidate, or null when the pool is empty.
 */
export const pickBestCandidate = <T extends RankableCandidate>(
  candidates: T[],
  metrics: Map<string, DispatchCandidateMetrics> | null | undefined,
  options: PickBestCandidateOptions
): T | null => {
  const ranked = rankCandidates(candidates, metrics, options);
  return ranked.length > 0 ? ranked[0].candidate : null;
};
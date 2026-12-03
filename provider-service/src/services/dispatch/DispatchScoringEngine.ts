/**
 * The single dispatch scorer.
 *
 * Every dispatch entry point — P1 (batch), P2 (single) and P3 (the admin
 * candidate picker) — ranks candidates through this engine, so the three
 * paths cannot drift apart (D18).
 *
 * The Bayesian helpers are re-exported from `@bharatclap/shared` so the admin
 * panel shows exactly the same maths the engine uses.
 */
import {
  adjustedRating,
  adjustedAcceptanceRate,
  reviewVolumeScore,
  workloadScore,
  newPartnerBoostPoints,
  DEFAULT_DISPATCH_WEIGHTS,
  ratingPriorMean,
  ratingPriorStrength,
  acceptancePriorRate,
  acceptancePriorStrength,
  type DispatchWeights as CanonicalDispatchWeights,
  type NewPartnerBoostConfig,
} from '@bharatclap/shared';

export { adjustedRating, adjustedAcceptanceRate, reviewVolumeScore, workloadScore };
export { newPartnerBoostPoints };
export type { NewPartnerBoostConfig };

export interface ScoreParameters {
  distanceMeters: number;
  /**
   * The legacy average rating. Kept for callers that only have this value.
   *
   * NOTE: `provider.providers.average_rating` is forced to 4.50 while
   * `rating_count < 5`, so it must NOT be used for ranking. When the raw
   * `ratingSum` / `ratingCount` pair is available (it always is in the
   * dispatch path) the Bayesian adjustment below is used instead.
   */
  overallRating?: number;
  isPriorityPackage: boolean;
  jobsToday: number;
  lastJobAssignedAt?: Date;
  consecutiveJobsToday?: number;
  fraudPenaltyScore?: number;
  arrivalConfidenceScore?: number; // 0 to 100

  // ── The signals the ranking adds (D9 / D10 / D11) ─────────────────────────
  /** provider.providers.rating_sum — the raw rating signal. */
  ratingSum?: number;
  /** provider.providers.rating_count — the raw rating signal. */
  ratingCount?: number;
  /** Genuine completed-job reviews for this partner. */
  genuineReviewCount?: number;
  /** The ALREADY adjusted acceptance rate (0..1). */
  acceptanceRate?: number;
  /** Raw accepted-offer count (used when `acceptanceRate` is absent). */
  acceptanceAccepted?: number;
  /** Raw decided-offer count (used when `acceptanceRate` is absent). */
  acceptanceDecided?: number;
  /** Bookings the partner is currently working on. */
  activeJobCount?: number;
  /**
   * The New Partner Boost bonus, in score points.
   *
   * It is computed by the picker from the stored band configuration and the
   * partner's GENUINE completed-job review count, then added to the weighted
   * total. It is a RANKING signal only — it lives inside the score, so it can
   * never bypass an eligibility rule (KYC, GPS, distance, daily quota,
   * availability or wallet), and the D13 kill switch disables it together with
   * every other ranking signal.
   */
  newPartnerBoostPoints?: number;
}

/**
 * The scoring weights.
 *
 * The canonical shape lives in `@bharatclap/shared` (that is what the admin
 * settings row stores). The engine accepts it with the two new signals
 * optional so an older caller that only knows the five original weights keeps
 * working — they simply fall back to the documented defaults.
 */
export interface DispatchWeights
  extends Omit<
    CanonicalDispatchWeights,
    'acceptanceRateWeight' | 'reviewVolumeWeight'
  > {
  acceptanceRateWeight?: number;
  reviewVolumeWeight?: number;
  arrivalConfidenceWeight?: number;
  cooldownConsecutiveLimit?: number;
  cooldownPenaltyFactor?: number;
}

/** The Bayesian priors the shrinkage uses. Configurable from the admin panel. */
export interface DispatchPriors {
  ratingPriorMean?: number;
  ratingPriorStrength?: number;
  acceptancePriorRate?: number;
  acceptancePriorStrength?: number;
}

export class DispatchScoringEngine {
  public calculateScore(
    params: ScoreParameters,
    weights: DispatchWeights,
    priors: DispatchPriors = {}
  ): number {
    const distKm = Math.max(0, params.distanceMeters / 1000);
    const distanceScore = Math.max(0, 100 - distKm * 5);

    // ── Rating (D9) ─────────────────────────────────────────────────────────
    // Bayesian shrinkage of the raw rating signal. `average_rating` is only
    // used as a last-resort fallback for callers that have nothing else.
    const ratingScore = (() => {
      const hasRawSignal = params.ratingSum !== undefined || params.ratingCount !== undefined;
      if (hasRawSignal) {
        const adjusted = adjustedRating(
          params.ratingSum ?? 0,
          params.ratingCount ?? 0,
          priors.ratingPriorMean ?? ratingPriorMean,
          priors.ratingPriorStrength ?? ratingPriorStrength
        );
        return (adjusted / 5) * 100;
      }
      const rating = params.overallRating || 4.5;
      return (rating / 5) * 100;
    })();

    // ── Acceptance rate (D10) ───────────────────────────────────────────────
    const acceptanceRate =
      params.acceptanceRate !== undefined
        ? params.acceptanceRate
        : adjustedAcceptanceRate(
            params.acceptanceAccepted ?? 0,
            params.acceptanceDecided ?? 0,
            priors.acceptancePriorRate ?? acceptancePriorRate,
            priors.acceptancePriorStrength ?? acceptancePriorStrength
          );
    const acceptanceScore = acceptanceRate * 100;

    const priorityScore = params.isPriorityPackage ? 100 : 0;

    // ── Workload / load balancing (D12) ─────────────────────────────────────
    const workload = workloadScore(params.jobsToday, params.activeJobCount ?? 0);

    // ── Review volume (D11) ─────────────────────────────────────────────────
    const reviewVolume = reviewVolumeScore(params.genuineReviewCount ?? 0);

    let recencyScore = 100;
    if (params.lastJobAssignedAt) {
      const minsSince = Math.floor((Date.now() - new Date(params.lastJobAssignedAt).getTime()) / 60000);
      recencyScore = Math.min(100, minsSince * 2);
    }

    const confidenceScore = params.arrivalConfidenceScore ?? 85;

    const wDist = (weights.distanceWeight ?? DEFAULT_DISPATCH_WEIGHTS.distanceWeight) / 100;
    const wRate = (weights.ratingWeight ?? DEFAULT_DISPATCH_WEIGHTS.ratingWeight) / 100;
    const wAcc = (weights.acceptanceRateWeight ?? DEFAULT_DISPATCH_WEIGHTS.acceptanceRateWeight) / 100;
    const wLoad = (weights.loadBalancingWeight ?? DEFAULT_DISPATCH_WEIGHTS.loadBalancingWeight) / 100;
    const wRev = (weights.reviewVolumeWeight ?? DEFAULT_DISPATCH_WEIGHTS.reviewVolumeWeight) / 100;
    const wRece = (weights.recencyWeight ?? DEFAULT_DISPATCH_WEIGHTS.recencyWeight) / 100;
    const wPrio = (weights.priorityPackageWeight ?? DEFAULT_DISPATCH_WEIGHTS.priorityPackageWeight) / 100;

    // ── The New Partner Boost ────────────────────────────────────────────────
    // A flat bonus inside the score. It is added AFTER the weighted total (so
    // the D12 weights still sum to 100) and the result is clamped to 100.
    const newPartnerBoost = Number(params.newPartnerBoostPoints ?? 0) || 0;

    let totalScore =
      distanceScore * wDist +
      ratingScore * wRate +
      acceptanceScore * wAcc +
      workload * wLoad +
      reviewVolume * wRev +
      recencyScore * wRece +
      priorityScore * wPrio +
      newPartnerBoost;

    // Cooldown penalty
    const consecutiveJobs = params.consecutiveJobsToday || 0;
    const cooldownLimit = weights.cooldownConsecutiveLimit || 5;
    if (consecutiveJobs >= cooldownLimit) {
      totalScore -= weights.cooldownPenaltyFactor || 20;
    }

    // Fraud penalty
    if (params.fraudPenaltyScore) {
      totalScore -= params.fraudPenaltyScore;
    }

    // The arrival-confidence weight is retained for the legacy enterprise
    // self-check script. It is NOT part of the D12 weight set and does not
    // influence the dispatch score.
    void confidenceScore;

    // The score is a 0..100 scale. The clamp keeps the boost from pushing a
    // perfect candidate above the scale.
    return Math.min(100, Math.max(0, totalScore));
  }
}

export const dispatchScoringEngine = new DispatchScoringEngine();
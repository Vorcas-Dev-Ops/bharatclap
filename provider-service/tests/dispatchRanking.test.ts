/**
 * Dispatch ranking — the Bayesian signals, the shared picker and the
 * cross-entry-point consistency (D9 / D10 / D11 / D12 / D13 / D18).
 *
 * The unit assertions here are pure maths. The structural assertions below
 * them pin the invariants that cannot be expressed as a number:
 *
 *   * all three dispatch entry points rank through ONE picker,
 *   * Tier 3 is deterministic instead of arbitrary database order,
 *   * `average_rating` (frozen at 4.50 below five reviews) is never the
 *     ranking signal.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  DEFAULT_DISPATCH_WEIGHTS,
  adjustedRating,
  adjustedAcceptanceRate,
  reviewVolumeScore,
  workloadScore,
  buildDispatchMetricsSql,
  buildDailyQuotaCountSql,
  buildQuotaAdvisoryLockKey,
  DEFAULT_DAILY_BOOKING_LIMIT,
} from '@bharatclap/shared';
import {
  rankCandidates,
  pickBestCandidate,
  type DispatchCandidateMetrics,
} from '../src/services/dispatch/candidateRanking';

const readRepoFile = (...segments: string[]): string =>
  fs.readFileSync(path.resolve(__dirname, ...segments), 'utf8');

const countOf = (source: string, needle: string): number =>
  source.split(needle).length - 1;

const providerSrc = (...segments: string[]): string =>
  readRepoFile('..', 'src', ...segments);

const repoSrc = (...segments: string[]): string =>
  readRepoFile('..', '..', ...segments);

// ─── Helpers ─────────────────────────────────────────────────────────────────

const metrics = (overrides: Partial<DispatchCandidateMetrics> = {}): DispatchCandidateMetrics => ({
  quotaUsedToday: 0,
  jobsToday: 0,
  activeJobCount: 0,
  acceptedCount: 0,
  declinedCount: 0,
  genuineReviewCount: 0,
  ratingSum: 0,
  ratingCount: 0,
  hasPriorityPackage: false,
  ...overrides,
});

const candidate = (id: string, distanceMeters: number, extra: Record<string, any> = {}) => ({
  id,
  _id: id,
  user_id: `user-${id}`,
  distance_meters: distanceMeters,
  ...extra,
});

/** Build the metrics map the picker expects, keyed by provider doc id. */
const metricsMap = (entries: Array<[string, DispatchCandidateMetrics]>) =>
  new Map(entries);

const rankOptions = (overrides: Record<string, any> = {}) => ({
  rankingEnabled: true,
  weights: DEFAULT_DISPATCH_WEIGHTS,
  ...overrides,
});

// ─── The Bayesian rating signal (D9) ────────────────────────────────────────

test('the rating signal is Bayesian-shrunk, never the frozen average_rating', () => {
  // 1 review @ 5.0  -> (5 + 10*4.0) / (1 + 10) = 4.0909
  assert.equal(Math.round(adjustedRating(5, 1) * 1000) / 1000, 4.091);
  // 200 reviews @ 4.2 -> (840 + 40) / 210 = 4.1905
  assert.equal(Math.round(adjustedRating(840, 200) * 1000) / 1000, 4.19);
  // 200 reviews @ 4.8 -> (960 + 40) / 210 = 4.7619
  assert.equal(Math.round(adjustedRating(960, 200) * 1000) / 1000, 4.762);
});

test('a well-reviewed partner outranks a single five-star review', () => {
  const ratingScore = (sum: number, count: number) => (adjustedRating(sum, count) / 5) * 100;
  assert.equal(Math.round(ratingScore(5, 1) * 10) / 10, 81.8);
  assert.equal(Math.round(ratingScore(840, 200) * 10) / 10, 83.8);
  assert.equal(Math.round(ratingScore(960, 200) * 10) / 10, 95.2);
  assert.ok(ratingScore(840, 200) > ratingScore(5, 1));
});

test('a partner with no reviews at all lands on the prior mean', () => {
  assert.equal(adjustedRating(0, 0), 4);
  assert.equal(adjustedRating(null, null), 4);
});

// ─── The acceptance-rate signal (D10) ───────────────────────────────────────

test('the acceptance rate is Bayesian-shrunk, so one accepted offer is not 100 %', () => {
  // 1 accepted of 1 decided -> (1 + 10*0.70) / (1 + 10) = 0.7273
  assert.equal(Math.round(adjustedAcceptanceRate(1, 1) * 1000) / 1000, 0.727);
  // 20 of 20 -> (20 + 7) / 30 = 0.900
  assert.equal(Math.round(adjustedAcceptanceRate(20, 20) * 1000) / 1000, 0.9);
});

test('the acceptance score of the worked sanity checks is 72.7 and 90.0', () => {
  assert.equal(Math.round(adjustedAcceptanceRate(1, 1) * 100 * 10) / 10, 72.7);
  assert.equal(Math.round(adjustedAcceptanceRate(20, 20) * 100 * 10) / 10, 90);
});

test('pending and cancelled offers are excluded from the decided set', () => {
  const sql = buildDispatchMetricsSql('$1', '$2').text;
  assert.equal(/jr\.status IN \('accepted','rejected','expired'\)/.test(sql), true);
  assert.equal(/'pending'/.test(sql), false);
  assert.equal(/'cancelled'/.test(sql), false);
});

// ─── The review-volume and workload signals (D11 / D12) ─────────────────────

test('the review-volume signal is log-scaled and caps at 100', () => {
  assert.equal(reviewVolumeScore(0), 0);
  // One genuine review is worth a little, but nowhere near full marks.
  assert.ok(reviewVolumeScore(1) > 0 && reviewVolumeScore(1) < 25);
  assert.ok(reviewVolumeScore(25) > 90 && reviewVolumeScore(25) <= 100);
  assert.equal(reviewVolumeScore(1000), 100);
  // Doubling the volume never doubles the score.
  assert.ok(reviewVolumeScore(50) < reviewVolumeScore(25) * 2);
});

test('the workload signal drops with jobs today and active jobs', () => {
  assert.equal(workloadScore(0, 0), 100);
  assert.equal(workloadScore(2, 0), 80);
  assert.equal(workloadScore(0, 2), 70);
  assert.equal(workloadScore(20, 0), 0);
});

// ─── The shared picker (D18) ────────────────────────────────────────────────

test('the picker prefers the better-reviewed partner at equal distance', () => {
  const pool = [candidate('a', 1000), candidate('b', 1000)];
  const m = metricsMap([
    ['a', metrics({ ratingSum: 5, ratingCount: 1, genuineReviewCount: 1, acceptedCount: 1 })],
    ['b', metrics({ ratingSum: 840, ratingCount: 200, genuineReviewCount: 200, acceptedCount: 20 })],
  ]);
  const best = pickBestCandidate(pool, m, rankOptions());
  assert.equal(best?.id, 'b');
});

test('the picker prefers the partner who accepts more often', () => {
  const pool = [candidate('low', 1000), candidate('high', 1000)];
  const m = metricsMap([
    ['low', metrics({ acceptedCount: 1, declinedCount: 0 })],
    ['high', metrics({ acceptedCount: 20, declinedCount: 0 })],
  ]);
  const best = pickBestCandidate(pool, m, rankOptions());
  assert.equal(best?.id, 'high');
});

test('the picker prefers the closer partner at equal rating', () => {
  const pool = [candidate('far', 9000), candidate('near', 500)];
  const m = metricsMap([
    ['far', metrics({ ratingSum: 20, ratingCount: 4 })],
    ['near', metrics({ ratingSum: 20, ratingCount: 4 })],
  ]);
  const best = pickBestCandidate(pool, m, rankOptions());
  assert.equal(best?.id, 'near');
});

test('the picker prefers the less loaded partner at equal distance and rating', () => {
  const pool = [candidate('busy', 1000), candidate('idle', 1000)];
  const m = metricsMap([
    ['busy', metrics({ jobsToday: 4, activeJobCount: 2 })],
    ['idle', metrics({ jobsToday: 0, activeJobCount: 0 })],
  ]);
  const best = pickBestCandidate(pool, m, rankOptions());
  assert.equal(best?.id, 'idle');
});

test('the tie-break is the provider id, so the pick is deterministic', () => {
  const pool = [candidate('zzz', 1000), candidate('aaa', 1000)];
  const m = metricsMap([
    ['zzz', metrics({ ratingSum: 20, ratingCount: 4 })],
    ['aaa', metrics({ ratingSum: 20, ratingCount: 4 })],
  ]);
  const first = pickBestCandidate(pool, m, rankOptions());
  const second = pickBestCandidate([...pool].reverse(), m, rankOptions());
  assert.equal(first?.id, 'aaa');
  assert.equal(second?.id, 'aaa');
});

test('repeated runs return the same provider', () => {
  const pool = [candidate('a', 1000), candidate('b', 2000), candidate('c', 3000)];
  const m = metricsMap([
    ['a', metrics({ ratingSum: 20, ratingCount: 4 })],
    ['b', metrics({ ratingSum: 20, ratingCount: 4 })],
    ['c', metrics({ ratingSum: 20, ratingCount: 4 })],
  ]);
  const ids = new Set<string>();
  for (let i = 0; i < 10; i += 1) {
    ids.add(String(pickBestCandidate(pool, m, rankOptions())?.id));
  }
  assert.equal(ids.size, 1);
});

test('the kill switch falls back to the distance-only pick', () => {
  const pool = [candidate('far', 9000), candidate('near', 500)];
  const m = metricsMap([
    // The far partner is the better partner on every signal — the kill switch
    // must ignore all of it.
    ['far', metrics({ ratingSum: 960, ratingCount: 200, genuineReviewCount: 200, acceptedCount: 40 })],
    ['near', metrics()],
  ]);
  const best = pickBestCandidate(pool, m, rankOptions({ rankingEnabled: false }));
  assert.equal(best?.id, 'near');
});

test('only active partners are ranked, and the restriction is applied BEFORE the ranking', () => {
  const pool = [
    candidate('inactive', 100, { user_id: 'user-inactive' }),
    candidate('active', 9000, { user_id: 'user-active' }),
  ];
  const m = metricsMap([
    ['inactive', metrics({ ratingSum: 960, ratingCount: 200, genuineReviewCount: 200, acceptedCount: 40 })],
    ['active', metrics()],
  ]);
  // The inactive partner would win on score; the active one must be picked.
  const best = pickBestCandidate(
    pool,
    m,
    rankOptions({ activeUserIds: new Set(['user-active']) })
  );
  assert.equal(best?.id, 'active');
});

test('when NO partner is active the whole pool is offered (the existing fallback)', () => {
  const pool = [candidate('a', 1000)];
  const m = metricsMap([['a', metrics()]]);
  const best = pickBestCandidate(pool, m, rankOptions({ activeUserIds: new Set(['someone-else']) }));
  assert.equal(best?.id, 'a');
});

test('an empty candidate pool yields no pick', () => {
  assert.equal(pickBestCandidate([], metricsMap([]), rankOptions()), null);
  assert.equal(rankCandidates([], metricsMap([]), rankOptions()).length, 0);
});

// ─── Cross-entry-point consistency (D18) ────────────────────────────────────

test('all three dispatch entry points rank through the SAME picker', () => {
  const dispatch = providerSrc('controllers', 'dispatchController.ts');
  const admin = providerSrc('controllers', 'provider', 'adminAssignmentController.ts');

  // P1 (batch) + P2 (single) → six tier sites, one helper.
  assert.equal(countOf(dispatch, 'selectBestCandidate('), 6);
  assert.equal(dispatch.includes('pickBestCandidate('), true);
  assert.equal(dispatch.includes("from '../services/dispatch/candidateRanking'"), true);

  // P3 (the admin candidate picker) → the same module.
  assert.equal(admin.includes('rankCandidates'), true);
  assert.equal(admin.includes('candidateRanking'), true);
});

test('the dispatch picker and the admin picker agree on the top candidate', () => {
  const pool = [candidate('a', 1000), candidate('b', 1000), candidate('c', 1000)];
  const m = metricsMap([
    ['a', metrics({ ratingSum: 0, ratingCount: 0 })],
    ['b', metrics({ ratingSum: 840, ratingCount: 200 })],
    ['c', metrics({ ratingSum: 5, ratingCount: 1 })],
  ]);
  const options = rankOptions();
  const viaPicker = pickBestCandidate(pool, m, options);
  const viaRank = rankCandidates(pool, m, options)[0]?.candidate;
  assert.equal(viaPicker?.id, 'b');
  assert.equal(viaRank?.id, viaPicker?.id);
});

test('the admin candidate list reports the quota flag and the score', () => {
  const admin = providerSrc('controllers', 'provider', 'adminAssignmentController.ts');
  assert.equal(admin.includes('quota_used_today'), true);
  assert.equal(admin.includes('at_daily_limit'), true);
  assert.equal(admin.includes('daily_limit'), true);
  assert.equal(admin.includes('score:'), true);
});

// ─── Tier 3 determinism (D18) ───────────────────────────────────────────────

test('Tier 3 orders its candidates deterministically', () => {
  const dispatch = providerSrc('controllers', 'dispatchController.ts');
  // The Tier-3 query orders by distance and then by provider id.
  assert.equal(dispatch.includes('ORDER BY distance_meters ASC, p.id ASC'), true);
  // It no longer forces the distance to zero.
  assert.equal(/0\s+as\s+distance_meters/i.test(dispatch), false);
  // ...and the ORDER BY comes before the LIMIT.
  const orderBy = dispatch.indexOf('ORDER BY distance_meters ASC, p.id ASC');
  const limit = dispatch.indexOf('LIMIT 50', orderBy);
  assert.ok(orderBy > -1, 'the Tier-3 ORDER BY must exist');
  assert.ok(limit > orderBy, 'the ORDER BY must precede the LIMIT');
});

test('both Tier-3 sites (single and batch) use the shared Tier-3 query', () => {
  const dispatch = providerSrc('controllers', 'dispatchController.ts');
  assert.equal(countOf(dispatch, 'buildTier3Query('), 2);
});

test('the Tier-3 query keeps the existing eligibility conditions', () => {
  const dispatch = providerSrc('controllers', 'dispatchController.ts');
  assert.equal(dispatch.includes("p.kyc_status = 'verified'"), true);
  assert.equal(dispatch.includes("p.status = 'active'"), true);
  assert.equal(dispatch.includes('p.deleted_at IS NULL'), true);
  assert.equal(dispatch.includes('p.dispatch_paused = FALSE'), true);
  assert.equal(
    dispatch.includes("(p.is_wallet_blocked = FALSE OR p.subscription_type = 'free_access')"),
    true
  );
});

// ─── The ranking signal sources ─────────────────────────────────────────────

test('the ranking metrics read rating_sum / rating_count, never average_rating', () => {
  const sql = buildDispatchMetricsSql('$1', '$2').text;
  assert.equal(sql.includes('rating_sum'), true);
  assert.equal(sql.includes('rating_count'), true);
  assert.equal(/average_rating/.test(sql), false);
});

test('the scoring engine only falls back to the legacy rating when the raw signal is absent', () => {
  const engine = providerSrc('services', 'dispatch', 'DispatchScoringEngine.ts');
  assert.equal(engine.includes('params.ratingSum ?? 0'), true);
  assert.equal(engine.includes('params.ratingCount ?? 0'), true);
  // The legacy average is a LAST-resort fallback, never the primary signal.
  assert.equal(engine.includes('params.overallRating || 4.5'), true);
  assert.ok(
    engine.indexOf('hasRawSignal') < engine.indexOf('params.overallRating'),
    'the raw signal must be checked first'
  );
});

test('the genuine-review count is joined to a completed booking', () => {
  const sql = buildDispatchMetricsSql('$1', '$2').text;
  assert.equal(/b\.status IN \('completed','service_completed'\)/.test(sql), true);
  assert.equal(sql.includes('booking.reviews'), true);
});

// ─── The daily-limit window and lock key (D7 / D16) ─────────────────────────

test('the quota window is the IST calendar day, computed by the database clock', () => {
  const sql = buildDailyQuotaCountSql('$1', '$2', '$3').text;
  assert.equal(sql.includes("AT TIME ZONE 'Asia/Kolkata'"), true);
  assert.equal(sql.includes('NOW()'), true);
  // The Node process clock is never consulted.
  assert.equal(/CURRENT_TIMESTAMP|new Date\(\)/.test(sql), false);
});

test('the quota count reads the ledger and reconciles the shapes that write no ledger row', () => {
  const sql = buildDailyQuotaCountSql('$1', '$2', '$3').text;
  assert.equal(sql.includes('booking.assignment_history'), true);
  assert.equal(sql.includes('booking.bookings'), true);
  // The ledger stores the provider DOC id, the bookings row the auth USER id.
  assert.equal(sql.includes('$1::uuid'), true);
  assert.equal(sql.includes('$2::uuid'), true);
  // The reconciliation must not double count a booking already in the ledger.
  assert.equal(sql.includes('NOT EXISTS'), true);
});

test('the quota advisory lock key space is disjoint from the calendar lock key', () => {
  const key = buildQuotaAdvisoryLockKey('user-123', '2026-12-01');
  assert.equal(key, 'quota:user-123:2026-12-01');
  // The calendar lock is keyed on the bare provider id.
  assert.notEqual(key, 'user-123');
  assert.equal(key.startsWith('quota:'), true);
});

test('the default daily limit is 5', () => {
  assert.equal(DEFAULT_DAILY_BOOKING_LIMIT, 5);
});

// ─── The weight set (D12) ───────────────────────────────────────────────────

test('the default weight set sums to 100 and carries the five required signals', () => {
  const w = DEFAULT_DISPATCH_WEIGHTS;
  const total =
    w.distanceWeight +
    w.ratingWeight +
    w.acceptanceRateWeight +
    w.loadBalancingWeight +
    w.reviewVolumeWeight +
    w.recencyWeight +
    w.priorityPackageWeight;
  assert.equal(total, 100);
  // distance + rating + acceptance rate + load balancing + review volume = 90
  assert.equal(
    w.distanceWeight +
      w.ratingWeight +
      w.acceptanceRateWeight +
      w.loadBalancingWeight +
      w.reviewVolumeWeight,
    90
  );
});

test('the admin settings surface exposes the new signals and the daily limit', () => {
  const source = providerSrc('controllers', 'provider', 'dispatchSettingsController.ts');
  assert.equal(source.includes('acceptanceRateWeight'), true);
  assert.equal(source.includes('reviewVolumeWeight'), true);
  assert.equal(source.includes('dailyBookingLimit'), true);
  assert.equal(source.includes('dispatchRankingEnabled'), true);
  // The dead knob is gone.
  assert.equal(/maxJobsPerDay:\s*\d/.test(source), false);
});

test('the admin UI offers the new sliders, the daily limit and the kill switch', () => {
  const source = readRepoFile(
    '..',
    '..',
    'frontend',
    'components',
    'admin',
    'settings',
    'DispatchSettingsPage.tsx'
  );
  assert.equal(source.includes('acceptanceRateWeight'), true);
  assert.equal(source.includes('reviewVolumeWeight'), true);
  assert.equal(source.includes('dailyBookingLimit'), true);
  assert.equal(source.includes('dispatchRankingEnabled'), true);
  // The dead knob is no longer offered.
  assert.equal(source.includes('maxJobsPerDay'), false);
});

test('the shared policy module stays pure', () => {
  const source = repoSrc('shared', 'src', 'utils', 'dispatchPolicy.ts');
  assert.equal(/\bINSERT\b/i.test(source), false);
  assert.equal(/\bUPDATE\b/i.test(source), false);
  assert.equal(/\bDELETE\b/i.test(source), false);
});

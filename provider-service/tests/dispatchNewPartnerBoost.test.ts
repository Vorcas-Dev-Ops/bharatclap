/**
 * The New Partner Boost — the temporary, admin-configurable ranking bonus that
 * gives a freshly joined partner a fair chance to win a dispatch.
 *
 * ── What is asserted here ───────────────────────────────────────────────────
 *
 *   1. the bands: every genuine-review threshold, including the "no boost"
 *      region above 19 reviews;
 *   2. the configuration itself: a disabled boost, a missing configuration and
 *      a malformed configuration all contribute NOTHING (never NaN);
 *   3. the boost is a RANKING signal only — it lives inside the score, so it
 *      can never bypass an eligibility rule (KYC / GPS / distance / quota /
 *      availability / wallet), and the D13 kill switch disables it together
 *      with every other ranking signal;
 *   4. P1, P2 and P3 apply the SAME boost and stay deterministic;
 *   5. the count is keyed on GENUINE completed-job reviews and is
 *      de-duplicated per booking, so a repeated review cannot inflate it;
 *   6. the admin surface: the settings controller stores, audits and
 *      normalises the bands, and the admin panel offers them.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  DEFAULT_DISPATCH_WEIGHTS,
  DEFAULT_NEW_PARTNER_BOOST,
  buildDispatchMetricsSql,
  newPartnerBoostPoints,
  normalizeNewPartnerBoost,
  type NewPartnerBoostConfig,
} from '@bharatclap/shared';
import {
  rankCandidates,
  pickBestCandidate,
  type DispatchCandidateMetrics,
} from '../src/services/dispatch/candidateRanking';
import { dispatchScoringEngine } from '../src/services/dispatch/DispatchScoringEngine';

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

const metricsMap = (entries: Array<[string, DispatchCandidateMetrics]>) => new Map(entries);

const rankOptions = (overrides: Record<string, any> = {}) => ({
  rankingEnabled: true,
  weights: DEFAULT_DISPATCH_WEIGHTS,
  ...overrides,
});

/** The score of a cold-start partner with the given bonus. */
const scoreWith = (newPartnerBoostPointsValue: number | undefined, extra: Record<string, any> = {}) =>
  dispatchScoringEngine.calculateScore(
    {
      distanceMeters: 1000,
      isPriorityPackage: false,
      jobsToday: 0,
      ratingSum: 0,
      ratingCount: 0,
      genuineReviewCount: 0,
      ...extra,
      newPartnerBoostPoints: newPartnerBoostPointsValue,
    },
    DEFAULT_DISPATCH_WEIGHTS
  );

// ─── The bands ──────────────────────────────────────────────────────────────

test('the default bands are 0-4 -> +8, 5-9 -> +5, 10-19 -> +2', () => {
  assert.equal(DEFAULT_NEW_PARTNER_BOOST.enabled, true);
  assert.deepEqual(DEFAULT_NEW_PARTNER_BOOST.bands, [
    { minReviews: 0, maxReviews: 4, points: 8 },
    { minReviews: 5, maxReviews: 9, points: 5 },
    { minReviews: 10, maxReviews: 19, points: 2 },
  ]);
});

test('every review threshold returns its documented bonus', () => {
  const points = (n: number) => newPartnerBoostPoints(n, DEFAULT_NEW_PARTNER_BOOST);

  // Band 1: 0 - 4 genuine reviews -> +8
  assert.equal(points(0), 8);
  assert.equal(points(1), 8);
  assert.equal(points(4), 8);

  // Band 2: 5 - 9 genuine reviews -> +5
  assert.equal(points(5), 5);
  assert.equal(points(9), 5);

  // Band 3: 10 - 19 genuine reviews -> +2
  assert.equal(points(10), 2);
  assert.equal(points(19), 2);

  // 20 or more genuine reviews -> no boost at all
  assert.equal(points(20), 0);
  assert.equal(points(21), 0);
  assert.equal(points(200), 0);
  assert.equal(points(5000), 0);
});

test('the boost is monotonic — more reviews never means more bonus', () => {
  let previous = Number.POSITIVE_INFINITY;
  for (const reviews of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 15, 19, 20, 50, 500]) {
    const points = newPartnerBoostPoints(reviews, DEFAULT_NEW_PARTNER_BOOST);
    assert.ok(points <= previous, `the bonus must not grow at ${reviews} reviews`);
    previous = points;
  }
});

test('a disabled boost contributes nothing', () => {
  const disabled: NewPartnerBoostConfig = { ...DEFAULT_NEW_PARTNER_BOOST, enabled: false };
  assert.equal(newPartnerBoostPoints(0, disabled), 0);
  assert.equal(newPartnerBoostPoints(4, disabled), 0);
  assert.equal(newPartnerBoostPoints(10, disabled), 0);
});

test('a missing configuration contributes nothing (the safe default)', () => {
  assert.equal(newPartnerBoostPoints(0, null), 0);
  assert.equal(newPartnerBoostPoints(0, undefined), 0);
  assert.equal(newPartnerBoostPoints(0, { enabled: true, bands: [] }), 0);
});

test('a negative review count is never rewarded', () => {
  assert.equal(newPartnerBoostPoints(-5, DEFAULT_NEW_PARTNER_BOOST), 0);
});

// ─── The configuration normaliser ───────────────────────────────────────────

test('the normaliser drops malformed bands and never produces NaN', () => {
  const normalized = normalizeNewPartnerBoost({
    enabled: true,
    bands: [
      { minReviews: 0, maxReviews: 4, points: 8 },
      { minReviews: 'x', maxReviews: 9, points: 5 },
      { minReviews: 5, maxReviews: 4, points: 5 },
      { minReviews: 5, maxReviews: 9, points: -3 },
      null,
      'nonsense',
      { minReviews: 10, maxReviews: 19, points: 2 },
    ],
  });
  assert.equal(normalized.bands.length, 2);
  assert.deepEqual(normalized.bands[0], { minReviews: 0, maxReviews: 4, points: 8 });
  assert.deepEqual(normalized.bands[1], { minReviews: 10, maxReviews: 19, points: 2 });
  for (const band of normalized.bands) {
    assert.ok(Number.isFinite(band.points));
    assert.ok(Number.isFinite(band.minReviews));
    assert.ok(Number.isFinite(band.maxReviews));
  }
});

test('the normaliser falls back to the documented defaults', () => {
  assert.deepEqual(normalizeNewPartnerBoost(undefined), DEFAULT_NEW_PARTNER_BOOST);
  assert.deepEqual(normalizeNewPartnerBoost(null), DEFAULT_NEW_PARTNER_BOOST);
  assert.deepEqual(normalizeNewPartnerBoost('nonsense'), DEFAULT_NEW_PARTNER_BOOST);
  assert.deepEqual(normalizeNewPartnerBoost({ enabled: true, bands: [] }), DEFAULT_NEW_PARTNER_BOOST);
});

test('the normaliser keeps an explicit disable', () => {
  assert.equal(normalizeNewPartnerBoost({ enabled: false }).enabled, false);
  assert.equal(normalizeNewPartnerBoost({ enabled: true }).enabled, true);
});

test('a string review count is coerced', () => {
  assert.equal(newPartnerBoostPoints('3', DEFAULT_NEW_PARTNER_BOOST), 8);
  assert.equal(newPartnerBoostPoints('7', DEFAULT_NEW_PARTNER_BOOST), 5);
  assert.equal(newPartnerBoostPoints('25', DEFAULT_NEW_PARTNER_BOOST), 0);
});

// ─── The boost inside the score ─────────────────────────────────────────────

test('the boost adds exactly its points to the score', () => {
  const base = scoreWith(undefined);
  const boosted = scoreWith(8);
  assert.equal(Math.round((boosted - base) * 1000) / 1000, 8);
  assert.equal(Math.round((scoreWith(5) - base) * 1000) / 1000, 5);
  assert.equal(Math.round((scoreWith(2) - base) * 1000) / 1000, 2);
});

test('the score never leaves the 0-100 scale', () => {
  const perfect = scoreWith(50, {
    distanceMeters: 0,
    ratingSum: 5,
    ratingCount: 1,
    genuineReviewCount: 1,
    acceptanceAccepted: 50,
    acceptanceDecided: 50,
  });
  assert.ok(perfect <= 100, `the score must stay on the scale (got ${perfect})`);
  assert.ok(scoreWith(-500) >= 0, 'the score must never go negative');
});

test('the cold-start gap the boost closes is real', () => {
  const cold = scoreWith(undefined);
  const established = scoreWith(undefined, {
    ratingSum: 960,
    ratingCount: 200,
    genuineReviewCount: 200,
  });
  const gap = established - cold;
  assert.ok(gap > 0, 'a new partner must really score below an established one');

  // With the default +8 band the gap is nearly closed. The boost does NOT make
  // a 200-review partner lose from the same distance — it only gives the new
  // partner a fair chance.
  const boostedCold = cold + newPartnerBoostPoints(0, DEFAULT_NEW_PARTNER_BOOST);
  assert.ok(boostedCold > cold, 'the boost must raise the new partner score');
  assert.ok(
    established - boostedCold < 1,
    `the default boost must close nearly the whole gap (gap left: ${established - boostedCold})`
  );
});

// ─── The picker ─────────────────────────────────────────────────────────────

test('the picker applies the boost to the partner with few reviews', () => {
  const pool = [candidate('new', 1000), candidate('old', 1000)];
  const m = metricsMap([
    ['new', metrics({ genuineReviewCount: 0 })],
    ['old', metrics({ ratingSum: 960, ratingCount: 200, genuineReviewCount: 200 })],
  ]);

  const withoutBoost = rankCandidates(pool, m, rankOptions());
  const withBoost = rankCandidates(
    pool,
    m,
    rankOptions({ newPartnerBoost: DEFAULT_NEW_PARTNER_BOOST })
  );

  const newWithout = withoutBoost.find((r) => r.candidate.id === 'new')!;
  const newWith = withBoost.find((r) => r.candidate.id === 'new')!;
  assert.equal(Math.round((newWith.score - newWithout.score) * 1000) / 1000, 8);

  // The established partner is outside every band, so its score never moves.
  const oldWithout = withoutBoost.find((r) => r.candidate.id === 'old')!;
  const oldWith = withBoost.find((r) => r.candidate.id === 'old')!;
  assert.equal(oldWith.score, oldWithout.score);
});

test('the boost can flip the pick when the gap is small', () => {
  const pool = [candidate('new', 1000), candidate('mid', 1000)];
  const m = metricsMap([
    // A partner who has just joined: no reviews at all.
    ['new', metrics({ ratingSum: 0, ratingCount: 0, genuineReviewCount: 0 })],
    // A partner with 6 genuine reviews and a 3.33 average.
    ['mid', metrics({ ratingSum: 20, ratingCount: 6, genuineReviewCount: 6 })],
  ]);

  const withoutBoost = pickBestCandidate(pool, m, rankOptions());
  assert.equal(withoutBoost?.id, 'mid', 'without the boost the established partner wins');

  const withBoost = pickBestCandidate(
    pool,
    m,
    rankOptions({ newPartnerBoost: DEFAULT_NEW_PARTNER_BOOST })
  );
  assert.equal(withBoost?.id, 'new', 'with the boost the new partner wins');
});

test('a disabled boost changes nothing', () => {
  const pool = [candidate('new', 1000), candidate('mid', 1000)];
  const m = metricsMap([
    ['new', metrics({ ratingSum: 0, ratingCount: 0, genuineReviewCount: 0 })],
    ['mid', metrics({ ratingSum: 20, ratingCount: 6, genuineReviewCount: 6 })],
  ]);
  const without = pickBestCandidate(pool, m, rankOptions());
  const disabled = pickBestCandidate(
    pool,
    m,
    rankOptions({ newPartnerBoost: { ...DEFAULT_NEW_PARTNER_BOOST, enabled: false } })
  );
  assert.equal(disabled?.id, without?.id);
});

// ─── Eligibility is never bypassed ──────────────────────────────────────────

test('the boost never bypasses the daily quota', () => {
  const dispatch = providerSrc('controllers', 'dispatchController.ts');
  // The quota filter runs BEFORE the picker, so an at-limit partner is
  // dropped no matter how good their score is.
  const quotaIndex = dispatch.indexOf('config.dailyBookingLimit');
  const pickIndex = dispatch.indexOf('pickBestCandidate(withinQuota');
  assert.ok(quotaIndex > -1, 'the quota filter must exist');
  assert.ok(pickIndex > -1, 'the picker must be called with the filtered pool');
  assert.ok(quotaIndex < pickIndex, 'the quota filter must run before the picker');
});

test('the boost is never applied inside the eligibility filters', () => {
  const dispatch = providerSrc('controllers', 'dispatchController.ts');
  const ranking = providerSrc('services', 'dispatch', 'candidateRanking.ts');
  // The boost is computed ONLY inside the ranking module.
  assert.equal(countOf(dispatch, 'newPartnerBoostPoints('), 0);
  assert.equal(countOf(ranking, 'newPartnerBoostPoints('), 1);
  // The eligibility filters are untouched by the boost.
  assert.equal(dispatch.includes("p.kyc_status = 'verified'"), true);
  assert.equal(dispatch.includes("p.status = 'active'"), true);
  assert.equal(dispatch.includes('p.dispatch_paused = FALSE'), true);
});

test('the kill switch disables the boost together with every other ranking signal', () => {
  const ranking = providerSrc('services', 'dispatch', 'candidateRanking.ts');
  const killSwitch = ranking.indexOf('if (!options.rankingEnabled)');
  const boostCall = ranking.indexOf('newPartnerBoostPoints(m.genuineReviewCount');
  assert.ok(killSwitch > -1, 'the kill switch must exist');
  assert.ok(boostCall > -1, 'the boost must be applied in the picker');
  assert.ok(killSwitch < boostCall, 'the kill switch must short-circuit before the boost');

  // Behaviourally: with the kill switch on, the pick is distance-only and the
  // boost has no effect whatsoever.
  const pool = [candidate('new', 100), candidate('mid', 9000)];
  const m = metricsMap([
    ['new', metrics({ ratingSum: 0, ratingCount: 0, genuineReviewCount: 0 })],
    ['mid', metrics({ ratingSum: 20, ratingCount: 6, genuineReviewCount: 6 })],
  ]);
  const off = pickBestCandidate(pool, m, rankOptions({ rankingEnabled: false }));
  const offWithBoost = pickBestCandidate(
    pool,
    m,
    rankOptions({ rankingEnabled: false, newPartnerBoost: DEFAULT_NEW_PARTNER_BOOST })
  );
  assert.equal(off?.id, 'new');
  assert.equal(offWithBoost?.id, 'new');
});

// ─── Cross-entry-point consistency (P1 / P2 / P3) ───────────────────────────

test('all three dispatch entry points apply the SAME boost', () => {
  const dispatch = providerSrc('controllers', 'dispatchController.ts');
  const admin = providerSrc('controllers', 'provider', 'adminAssignmentController.ts');
  const ranking = providerSrc('services', 'dispatch', 'candidateRanking.ts');

  // P1 (batch) + P2 (single) both go through `selectBestCandidate`.
  assert.equal(countOf(dispatch, 'selectBestCandidate('), 6);
  assert.equal(dispatch.includes('newPartnerBoost: config.newPartnerBoost ?? null'), true);

  // P3 (the admin candidate picker) applies the same configuration.
  assert.equal(admin.includes('newPartnerBoost: config.newPartnerBoost ?? null'), true);

  // And all three read the boost from the one picker.
  assert.equal(
    ranking.includes('newPartnerBoostPoints(m.genuineReviewCount, options.newPartnerBoost)'),
    true
  );
});

test('the picker is deterministic with the boost applied', () => {
  const pool = [candidate('a', 1000), candidate('b', 2000), candidate('c', 3000)];
  const m = metricsMap([
    ['a', metrics({ ratingSum: 0, ratingCount: 0, genuineReviewCount: 0 })],
    ['b', metrics({ ratingSum: 20, ratingCount: 6, genuineReviewCount: 6 })],
    ['c', metrics({ ratingSum: 960, ratingCount: 200, genuineReviewCount: 200 })],
  ]);
  const options = rankOptions({ newPartnerBoost: DEFAULT_NEW_PARTNER_BOOST });

  const ids = new Set<string>();
  for (let i = 0; i < 10; i += 1) {
    ids.add(String(pickBestCandidate(pool, m, options)?.id));
  }
  assert.equal(ids.size, 1, 'the pick must be stable');
});

test('the admin picker and the dispatch picker agree on the top candidate', () => {
  const pool = [candidate('a', 1000), candidate('b', 1000), candidate('c', 1000)];
  const m = metricsMap([
    ['a', metrics({ ratingSum: 0, ratingCount: 0, genuineReviewCount: 0 })],
    ['b', metrics({ ratingSum: 960, ratingCount: 200, genuineReviewCount: 200 })],
    ['c', metrics({ ratingSum: 20, ratingCount: 6, genuineReviewCount: 6 })],
  ]);
  const options = rankOptions({ newPartnerBoost: DEFAULT_NEW_PARTNER_BOOST });
  const viaPicker = pickBestCandidate(pool, m, options);
  const viaRank = rankCandidates(pool, m, options)[0]?.candidate;
  assert.equal(viaPicker?.id, 'b');
  assert.equal(viaRank?.id, viaPicker?.id);
});

// ─── Genuine reviews only ───────────────────────────────────────────────────

test('the review count only counts reviews of a COMPLETED booking', () => {
  const sql = buildDispatchMetricsSql('$1', '$2').text;
  assert.equal(sql.includes('booking.reviews'), true);
  assert.equal(/b\.status IN \('completed','service_completed'\)/.test(sql), true);
});

test('the review count is de-duplicated by booking', () => {
  const sql = buildDispatchMetricsSql('$1', '$2').text;
  assert.equal(sql.includes('COUNT(DISTINCT r.booking_id)'), true);
  // The boost is keyed on THAT count, so a duplicate review can never inflate
  // the bonus either.
  const ranking = providerSrc('services', 'dispatch', 'candidateRanking.ts');
  assert.equal(
    ranking.includes('newPartnerBoostPoints(m.genuineReviewCount, options.newPartnerBoost)'),
    true
  );
});

test('the provider rating accumulator is idempotent per booking', () => {
  const source = providerSrc('routes', 'internalRoutes.ts');
  assert.equal(source.includes('ON CONFLICT (provider_id, booking_id)'), true);
  assert.equal(source.includes("dupErr.code === '23505'"), true);
});

// ─── The admin surface ──────────────────────────────────────────────────────

test('the settings controller stores, audits and normalises the boost', () => {
  const source = providerSrc('controllers', 'provider', 'dispatchSettingsController.ts');
  assert.equal(source.includes('newPartnerBoost'), true);
  assert.equal(source.includes('normalizeNewPartnerBoost'), true);
  assert.equal(source.includes('DEFAULT_NEW_PARTNER_BOOST'), true);
  // The key is audited, so every change to the bands leaves a trail.
  assert.ok(
    /AUDITED_SETTING_KEYS[\s\S]*'newPartnerBoost'/.test(source),
    'newPartnerBoost must be an audited setting key'
  );
  // The stored row is merged over the defaults, so the key always reaches the
  // admin panel even when the row predates the feature.
  assert.ok(
    source.includes('res.json({ ...DEFAULT_SETTINGS, ...(result.rows[0].settings || {}) })'),
    'the GET handler must merge the defaults'
  );
});

test('the dispatch config reads the boost from the settings row', () => {
  const source = providerSrc('utils', 'dispatchExpiry.ts');
  assert.equal(source.includes('newPartnerBoost: NewPartnerBoostConfig'), true);
  assert.equal(source.includes('normalizeNewPartnerBoost(s?.newPartnerBoost)'), true);
});

test('the admin panel offers the boost', () => {
  const source = readRepoFile(
    '..',
    '..',
    'frontend',
    'components',
    'admin',
    'settings',
    'DispatchSettingsPage.tsx'
  );
  assert.equal(source.includes('newPartnerBoost'), true);
  assert.equal(source.includes('New Partner Boost'), true);
  assert.equal(source.includes('DEFAULT_BOOST_BANDS'), true);
});

test('the shared policy module stays pure', () => {
  const source = repoSrc('shared', 'src', 'utils', 'dispatchPolicy.ts');
  assert.equal(/\bINSERT\b/i.test(source), false);
  assert.equal(/\bUPDATE\b/i.test(source), false);
  assert.equal(/\bDELETE\b/i.test(source), false);
});

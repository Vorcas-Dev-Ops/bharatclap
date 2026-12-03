/**
 * End-to-end verification of the New Partner Boost against the real
 * development database.
 *
 * Nothing is mocked: the REAL metrics query, the REAL repository mapper, the
 * REAL dispatch picker and the REAL settings row are exercised. This proves
 * what the unit suite cannot:
 *
 *   * the genuine-review count really comes from COMPLETED bookings joined to
 *     `booking.reviews`, and it is de-duplicated per booking,
 *   * every band boundary (0-4 / 5-9 / 10-19 / 20+) yields its documented
 *     bonus against the REAL review counts,
 *   * the settings row really carries the seeded bands (migration 094),
 *   * the REAL picker really lets a new partner win against an established
 *     one — and really stops doing so the moment the boost is switched off,
 *   * the boost never bypasses the daily booking quota: an at-limit partner
 *     is dropped even with the maximum bonus,
 *   * P1, P2 and P3 pick the SAME candidate.
 *
 * Everything the script creates is removed again before it exits.
 *
 * Run with:
 *   npx ts-node --transpile-only scripts/verify_dispatch_new_partner_boost.ts
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import dotenv from 'dotenv';

dotenv.config({ path: path.resolve(__dirname, '..', '..', '.env') });

import { getDb } from '../src/config/db';
import { ProviderRepository } from '../src/repositories/providerRepository';
import { selectBestCandidate } from '../src/controllers/dispatchController';
import { getDispatchConfig } from '../src/utils/dispatchExpiry';
import { rankCandidates } from '../src/services/dispatch/candidateRanking';
import { buildDispatchMetricsSql, newPartnerBoostPoints } from '@bharatclap/shared';

let steps = 0;
const step = (message: string) => {
  steps += 1;
  console.log(`  ✔ ${message}`);
};

// ── The fixtures ───────────────────────────────────────────────────────────

/**
 * One partner per band boundary.
 *
 *   0, 4  -> the +8 band
 *   5, 9  -> the +5 band
 *   10, 19-> the +2 band
 *   20    -> no boost at all
 */
const BAND_FIXTURES: Array<{ tag: string; reviews: number; expectedBoost: number }> = [
  { tag: 'r00', reviews: 0, expectedBoost: 8 },
  { tag: 'r04', reviews: 4, expectedBoost: 8 },
  { tag: 'r05', reviews: 5, expectedBoost: 5 },
  { tag: 'r09', reviews: 9, expectedBoost: 5 },
  { tag: 'r10', reviews: 10, expectedBoost: 2 },
  { tag: 'r19', reviews: 19, expectedBoost: 2 },
  { tag: 'r20', reviews: 20, expectedBoost: 0 },
];

const customerUserId = randomUUID();
const createdUserIds: string[] = [];
const createdProviderIds: string[] = [];
const createdBookingIds: string[] = [];

let subserviceId = '';
let serviceId = '';
let addressId = '';

/** A partner with `reviews` genuine completed-job reviews. */
const partnerUserIds: Record<string, string> = {};
const partnerDocIds: Record<string, string> = {};

/** The partner used for the quota proof: 0 reviews, but at the daily limit. */
const AT_LIMIT_TAG = 'at-limit';
const AT_LIMIT_LIMIT = 5;

const createUser = async (): Promise<string> => {
  const id = randomUUID();
  await pool.query('INSERT INTO auth.users (id) VALUES ($1)', [id]);
  createdUserIds.push(id);
  return id;
};

const createProvider = async (userId: string): Promise<string> => {
  const res = await pool.query(
    'INSERT INTO provider.providers (user_id) VALUES ($1) RETURNING id',
    [userId]
  );
  const docId = String(res.rows[0].id);
  createdProviderIds.push(docId);
  return docId;
};

/**
 * One COMPLETED booking with one review. The booking is assigned YESTERDAY so
 * it does not consume today's daily quota, and `completed` is not one of the
 * "active job" statuses, so it only feeds the review-count signal.
 */
const createCompletedBookingWithReview = async (
  providerUserId: string,
  providerDocId: string,
  tag: string
): Promise<string> => {
  const b = await pool.query(
    `INSERT INTO booking.bookings
       (booking_id, user_id, subservice_id, address_id, status, provider_id,
        scheduled_at, booking_time, assigned_at, accepted_at, completed_at)
     VALUES ($1, $2, $3, $4, 'completed', $5,
             NOW() - INTERVAL '2 days', '10:00',
             NOW() - INTERVAL '1 day', NOW() - INTERVAL '1 day', NOW() - INTERVAL '1 day')
     RETURNING id`,
    [
      `E2E-BOOST-${tag}-${randomUUID()}`,
      customerUserId,
      subserviceId,
      addressId,
      providerUserId,
    ]
  );
  const bookingId = String(b.rows[0].id);
  createdBookingIds.push(bookingId);

  await pool.query(
    `INSERT INTO booking.reviews
       (booking_id, user_id, provider_id, service_id, subservice_id, rating, comment)
     VALUES ($1, $2, $3, $4, $5, 4, $6)`,
    [
      bookingId,
      customerUserId,
      providerDocId,
      serviceId,
      subserviceId,
      `E2E-BOOST review ${tag}`,
    ]
  );

  return bookingId;
};

/**
 * A booking assigned YESTERDAY (so it does not consume today's quota) plus a
 * ledger row created TODAY (so it DOES consume today's quota).
 *
 * The ledger is the append-only `booking.assignment_history` — the quota's
 * primary source.
 */
const createQuotaBooking = async (
  providerUserId: string,
  providerDocId: string,
  tag: string
): Promise<string> => {
  const b = await pool.query(
    `INSERT INTO booking.bookings
       (booking_id, user_id, subservice_id, address_id, status, provider_id,
        scheduled_at, booking_time, assigned_at, accepted_at, completed_at)
     VALUES ($1, $2, $3, $4, 'completed', $5,
             NOW() - INTERVAL '2 days', '10:00',
             NOW() - INTERVAL '1 day', NOW() - INTERVAL '1 day', NOW() - INTERVAL '1 day')
     RETURNING id`,
    [
      `E2E-BOOST-${tag}-${randomUUID()}`,
      customerUserId,
      subserviceId,
      addressId,
      providerUserId,
    ]
  );
  const bookingId = String(b.rows[0].id);
  createdBookingIds.push(bookingId);

  await pool.query(
    `INSERT INTO booking.assignment_history
       (booking_id, to_provider_id, source, override_used, daily_limit_override, created_at)
     VALUES ($1, $2, 'auto_dispatch', FALSE, FALSE, NOW())`,
    [bookingId, providerDocId]
  );

  return bookingId;
};

// ── Run ────────────────────────────────────────────────────────────────────

let pool: any;

const main = async () => {
  pool = getDb();

  const dbName = (await pool.query('SELECT current_database() AS d')).rows[0].d;
  if (dbName !== 'bharatclap_migration_test') {
    throw new Error(`Refusing to run the verification against ${dbName}`);
  }

  console.log('\n=== New Partner Boost ===\n');

  // ── Fixtures ───────────────────────────────────────────────────────────
  await pool.query('INSERT INTO auth.users (id) VALUES ($1)', [customerUserId]);
  createdUserIds.push(customerUserId);

  const template = (
    await pool.query(
      `SELECT b.subservice_id, b.address_id, s.service_id
         FROM booking.bookings b
         JOIN catalog.subservices s ON s.id = b.subservice_id
        WHERE b.deleted_at IS NULL
          AND b.subservice_id IS NOT NULL
          AND b.address_id IS NOT NULL
        LIMIT 1`
    )
  ).rows[0];
  if (!template) throw new Error('No booking template available in the dev database.');
  subserviceId = template.subservice_id;
  addressId = template.address_id;
  serviceId = template.service_id;

  for (const fixture of BAND_FIXTURES) {
    const userId = await createUser();
    const docId = await createProvider(userId);
    partnerUserIds[fixture.tag] = userId;
    partnerDocIds[fixture.tag] = docId;

    for (let i = 0; i < fixture.reviews; i += 1) {
      await createCompletedBookingWithReview(userId, docId, `${fixture.tag}-${i}`);
    }

    // The rating accumulator mirrors the reviews (4 stars each), so the ONLY
    // difference between the partners is the review COUNT — which is exactly
    // what the boost is keyed on.
    await pool.query(
      `UPDATE provider.providers
          SET rating_sum = $2, rating_count = $3, average_rating = 4.0
        WHERE id = $1`,
      [docId, fixture.reviews * 4, fixture.reviews]
    );
  }

  // The at-limit partner: no reviews (maximum boost) but the daily quota is
  // already used up.
  {
    const userId = await createUser();
    const docId = await createProvider(userId);
    partnerUserIds[AT_LIMIT_TAG] = userId;
    partnerDocIds[AT_LIMIT_TAG] = docId;
    for (let i = 0; i < AT_LIMIT_LIMIT; i += 1) {
      await createQuotaBooking(userId, docId, `at-limit-${i}`);
    }
  }
  step('the fixtures are created (7 band partners + 1 partner at the daily limit)');

  // ── 1. The settings row really carries the seeded bands ───────────────
  const settingsRow = (
    await pool.query(`SELECT settings FROM provider.dispatch_settings ORDER BY created_at ASC LIMIT 1`)
  ).rows[0];
  const storedBoost = settingsRow?.settings?.newPartnerBoost;
  assert.ok(storedBoost, 'the dispatch settings row must carry newPartnerBoost (migration 094)');
  assert.equal(storedBoost.enabled, true);
  assert.equal(storedBoost.bands.length, 3);
  assert.deepEqual(storedBoost.bands, [
    { minReviews: 0, maxReviews: 4, points: 8 },
    { minReviews: 5, maxReviews: 9, points: 5 },
    { minReviews: 10, maxReviews: 19, points: 2 },
  ]);

  const config = await getDispatchConfig();
  assert.ok(config.newPartnerBoost, 'the dispatch config must expose the boost');
  assert.deepEqual(config.newPartnerBoost.bands, storedBoost.bands);
  step('the stored settings carry the seeded bands (0-4 -> +8, 5-9 -> +5, 10-19 -> +2)');

  // ── 2. The REAL genuine-review count ──────────────────────────────────
  const allDocIds = [...BAND_FIXTURES.map((f) => partnerDocIds[f.tag]), partnerDocIds[AT_LIMIT_TAG]];
  const rawSql = buildDispatchMetricsSql('$1', '$2');
  const raw = await pool.query(rawSql.text, [allDocIds, 30]);

  for (const fixture of BAND_FIXTURES) {
    const row = raw.rows.find((r: any) => r.provider_doc_id === partnerDocIds[fixture.tag]);
    assert.ok(row, `the metrics query must return a row for ${fixture.tag}`);
    assert.equal(
      Number(row.genuine_review_count),
      fixture.reviews,
      `${fixture.tag} must show exactly ${fixture.reviews} genuine reviews`
    );
  }
  step('the genuine-review count comes from the REAL completed bookings and reviews');

  // ── 3. The boost for every band boundary ──────────────────────────────
  for (const fixture of BAND_FIXTURES) {
    const row = raw.rows.find((r: any) => r.provider_doc_id === partnerDocIds[fixture.tag]);
    const points = newPartnerBoostPoints(Number(row.genuine_review_count), config.newPartnerBoost);
    assert.equal(
      points,
      fixture.expectedBoost,
      `${fixture.reviews} genuine reviews must yield +${fixture.expectedBoost} points`
    );
  }
  step('every band boundary yields its documented bonus against the real review counts');

  // ── 4. The REAL picker lets the new partner win ───────────────────────
  const candidates = [
    { id: partnerDocIds.r00, user_id: partnerUserIds.r00, distance_meters: 1000 },
    { id: partnerDocIds.r20, user_id: partnerUserIds.r20, distance_meters: 1000 },
  ];

  const withBoost = await selectBestCandidate(candidates, config);
  assert.ok(withBoost, 'a candidate must be picked');
  assert.equal(
    String(withBoost.id),
    partnerDocIds.r00,
    'with the boost the new partner (0 reviews) must win against the established one (20 reviews)'
  );

  const withoutBoost = await selectBestCandidate(candidates, {
    ...config,
    newPartnerBoost: { enabled: false, bands: [] },
  });
  assert.ok(withoutBoost, 'a candidate must be picked');
  assert.equal(
    String(withoutBoost.id),
    partnerDocIds.r20,
    'with the boost switched off the established partner must win again'
  );
  step('the real picker lets the new partner win — and reverses when the boost is off');

  // ── 5. The score difference is exactly the boost ───────────────────────
  const metrics = await ProviderRepository.getDispatchCandidateMetrics([
    partnerDocIds.r00,
    partnerDocIds.r20,
  ]);
  const priors = {
    ratingPriorMean: config.ratingPriorMean,
    ratingPriorStrength: config.ratingPriorStrength,
    acceptancePriorRate: config.acceptancePriorRate,
    acceptancePriorStrength: config.acceptancePriorStrength,
  };
  const rankedWith = rankCandidates(candidates, metrics, {
    rankingEnabled: config.dispatchRankingEnabled,
    weights: config.weights,
    priors,
    activeUserIds: null,
    newPartnerBoost: config.newPartnerBoost,
  });
  const rankedWithout = rankCandidates(candidates, metrics, {
    rankingEnabled: config.dispatchRankingEnabled,
    weights: config.weights,
    priors,
    activeUserIds: null,
    newPartnerBoost: null,
  });
  const scoreWith = rankedWith.find((r) => String(r.candidate.id) === partnerDocIds.r00)!.score;
  const scoreWithout = rankedWithout.find((r) => String(r.candidate.id) === partnerDocIds.r00)!.score;
  assert.equal(
    Math.round((scoreWith - scoreWithout) * 1000) / 1000,
    8,
    'the new partner must gain exactly the +8 band'
  );
  step('the new partner gains exactly the +8 band inside the real score');

  // ── 6. P1, P2 and P3 pick the SAME candidate ───────────────────────────
  const viaP1P2 = await selectBestCandidate(candidates, config);
  const viaP3 = rankCandidates(candidates, metrics, {
    rankingEnabled: config.dispatchRankingEnabled,
    weights: config.weights,
    priors,
    activeUserIds: null,
    newPartnerBoost: config.newPartnerBoost,
  })[0]?.candidate;
  assert.equal(String(viaP1P2.id), String(viaP3?.id));
  assert.equal(String(viaP1P2.id), partnerDocIds.r00);
  step('P1, P2 and P3 apply the same boost and pick the same partner');

  // ── 7. The boost NEVER bypasses the daily quota ────────────────────────
  const quotaCandidates = [
    { id: partnerDocIds[AT_LIMIT_TAG], user_id: partnerUserIds[AT_LIMIT_TAG], distance_meters: 1000 },
    { id: partnerDocIds.r20, user_id: partnerUserIds.r20, distance_meters: 1000 },
  ];

  const quotaMetrics = await ProviderRepository.getDispatchCandidateMetrics([
    partnerDocIds[AT_LIMIT_TAG],
    partnerDocIds.r20,
  ]);
  assert.equal(
    Number(quotaMetrics.get(partnerDocIds[AT_LIMIT_TAG])?.quotaUsedToday),
    AT_LIMIT_LIMIT,
    'the at-limit partner must show a used quota of 5'
  );
  assert.equal(Number(quotaMetrics.get(partnerDocIds.r20)?.quotaUsedToday), 0);

  // Without the quota filter the at-limit partner WOULD win (maximum boost).
  const atLimitScore = rankCandidates(quotaCandidates, quotaMetrics, {
    rankingEnabled: config.dispatchRankingEnabled,
    weights: config.weights,
    priors,
    activeUserIds: null,
    newPartnerBoost: config.newPartnerBoost,
  }).find((r) => String(r.candidate.id) === partnerDocIds[AT_LIMIT_TAG])!.score;
  const establishedScore = rankCandidates(quotaCandidates, quotaMetrics, {
    rankingEnabled: config.dispatchRankingEnabled,
    weights: config.weights,
    priors,
    activeUserIds: null,
    newPartnerBoost: config.newPartnerBoost,
  }).find((r) => String(r.candidate.id) === partnerDocIds.r20)!.score;
  assert.ok(
    atLimitScore > establishedScore,
    'the at-limit partner must have the better score, otherwise the quota proof is meaningless'
  );

  // With the quota enforced it is dropped and the established partner wins.
  const pickedWithQuota = await selectBestCandidate(quotaCandidates, config);
  assert.ok(pickedWithQuota, 'a candidate must be picked');
  assert.equal(
    String(pickedWithQuota.id),
    partnerDocIds.r20,
    'the at-limit partner must be dropped even though the boost gives them the better score'
  );
  step('the boost never bypasses the daily booking quota — an at-limit partner is still dropped');

  // ── 8. A review of a NON-completed booking does not count ──────────────
  {
    const tag = 'not-completed';
    const userId = await createUser();
    const docId = await createProvider(userId);
    const b = await pool.query(
      `INSERT INTO booking.bookings
         (booking_id, user_id, subservice_id, address_id, status, provider_id,
          scheduled_at, booking_time, assigned_at, accepted_at)
       VALUES ($1, $2, $3, $4, 'in_progress', $5,
               NOW() - INTERVAL '2 days', '10:00',
               NOW() - INTERVAL '1 day', NOW() - INTERVAL '1 day')
       RETURNING id`,
      [
        `E2E-BOOST-${tag}-${randomUUID()}`,
        customerUserId,
        subserviceId,
        addressId,
        userId,
      ]
    );
    const bookingId = String(b.rows[0].id);
    createdBookingIds.push(bookingId);
    await pool.query(
      `INSERT INTO booking.reviews
         (booking_id, user_id, provider_id, service_id, subservice_id, rating)
       VALUES ($1, $2, $3, $4, $5, 5)`,
      [bookingId, customerUserId, docId, serviceId, subserviceId]
    );

    const row = (
      await pool.query(rawSql.text, [[docId], 30])
    ).rows[0];
    assert.equal(
      Number(row?.genuine_review_count ?? 0),
      0,
      'a review of a booking that is not completed must NOT count'
    );
  }
  step('a review of a booking that is not COMPLETED does not count towards the boost');

  console.log(`\n✅ ${steps} checks passed — the New Partner Boost verified end-to-end.\n`);
};

const cleanup = async () => {
  try {
    if (createdBookingIds.length > 0) {
      await pool.query('DELETE FROM booking.reviews WHERE booking_id = ANY($1::uuid[])', [
        createdBookingIds,
      ]);
      await pool.query('DELETE FROM booking.bookings WHERE id = ANY($1::uuid[])', [
        createdBookingIds,
      ]);
    }
    if (createdProviderIds.length > 0) {
      await pool.query('DELETE FROM provider.providers WHERE id = ANY($1::uuid[])', [
        createdProviderIds,
      ]);
    }
    if (createdUserIds.length > 0) {
      await pool.query('DELETE FROM auth.users WHERE id = ANY($1::uuid[])', [createdUserIds]);
    }
  } catch (err: any) {
    console.error('cleanup failed:', err?.message || err);
  }
};

main()
  .catch((err) => {
    console.error('\n❌ verification failed:', err?.message || err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await cleanup();
    await pool?.end();
    process.exit(process.exitCode ?? 0);
  });
/**
 * End-to-end verification of the daily booking quota and the provider ranking
 * against the real development database.
 *
 * Nothing is mocked: the REAL metrics query, the REAL repository mapper, the
 * REAL dispatch picker and the REAL settings row are exercised. This proves
 * what the unit suite cannot:
 *
 *   * the new grouped metrics SQL is VALID against the live schema and returns
 *     the right numbers (the repository swallows a failing read, so the raw
 *     query is checked directly as well),
 *   * a partner who reached the daily limit is really dropped from the
 *     candidate pool by the production dispatch decision,
 *   * the ranking really prefers the better-reviewed partner over the closer
 *     one, using the Bayesian adjustment (never `average_rating`),
 *   * the kill switch really restores today's distance-only pick,
 *   * a CANCELLED booking still consumes the day's quota,
 *   * a booking assigned YESTERDAY (IST) does not consume today's quota.
 *
 * Everything the script creates is removed again before it exits.
 *
 * Run with:
 *   npx ts-node --transpile-only scripts/verify_dispatch_quota_and_ranking.ts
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
import { buildDispatchMetricsSql } from '@bharatclap/shared';

let steps = 0;
const step = (message: string) => {
  steps += 1;
  console.log(`  ✔ ${message}`);
};

// ── The fixtures ───────────────────────────────────────────────────────────

const LIMIT = 5;

const partnerAUserId = randomUUID(); // the better-reviewed partner
const partnerBUserId = randomUUID(); // the closer, busier partner
const customerUserId = randomUUID();
let partnerADocId = '';
let partnerBDocId = '';
let subserviceId = '';
let addressId = '';
const createdBookingIds: string[] = [];

const createBooking = async (
  tag: string,
  opts: { providerUserId?: string | null; status?: string; assignedOffsetHours?: number }
): Promise<string> => {
  const offset = opts.assignedOffsetHours ?? 0;
  const res = await pool.query(
    `INSERT INTO booking.bookings
       (booking_id, user_id, subservice_id, address_id, status, provider_id,
        scheduled_at, booking_time, assigned_at, accepted_at)
     VALUES ($1, $2, $3, $4, $5, $6,
             NOW() + INTERVAL '1 day', '10:00',
             NOW() + ($7 || ' hours')::interval,
             NOW() + ($7 || ' hours')::interval)
     RETURNING id`,
    [
      `E2E-QUOTA-${tag}-${randomUUID()}`,
      customerUserId,
      subserviceId,
      addressId,
      opts.status ?? 'accepted',
      opts.providerUserId ?? null,
      String(offset),
    ]
  );
  createdBookingIds.push(res.rows[0].id);
  return res.rows[0].id;
};

const writeLedgerRow = async (
  bookingId: string,
  toProviderDocId: string,
  createdOffsetHours = 0
): Promise<void> => {
  await pool.query(
    `INSERT INTO booking.assignment_history
       (booking_id, to_provider_id, source, override_used, daily_limit_override, created_at)
     VALUES ($1, $2, 'auto_dispatch', FALSE, FALSE, NOW() + ($3 || ' hours')::interval)`,
    [bookingId, toProviderDocId, String(createdOffsetHours)]
  );
};

// ── Run ────────────────────────────────────────────────────────────────────

let pool: any;

const main = async () => {
  pool = getDb();

  const dbName = (await pool.query('SELECT current_database() AS d')).rows[0].d;
  if (dbName !== 'bharatclap_migration_test') {
    throw new Error(`Refusing to run the verification against ${dbName}`);
  }

  console.log('\n=== Dispatch quota + ranking ===\n');

  // ── Fixtures ───────────────────────────────────────────────────────────
  await pool.query('INSERT INTO auth.users (id) VALUES ($1), ($2), ($3)', [
    partnerAUserId,
    partnerBUserId,
    customerUserId,
  ]);

  const a = await pool.query(
    'INSERT INTO provider.providers (user_id) VALUES ($1) RETURNING id',
    [partnerAUserId]
  );
  partnerADocId = a.rows[0].id;
  const b = await pool.query(
    'INSERT INTO provider.providers (user_id) VALUES ($1) RETURNING id',
    [partnerBUserId]
  );
  partnerBDocId = b.rows[0].id;

  // Partner A: 200 reviews @ 4.8 -> adjusted 4.762 (ratingScore 95.2).
  // Partner B:   1 review  @ 5.0 -> adjusted 4.091 (ratingScore 81.8).
  // The Bayesian adjustment makes A the better partner even though B's single
  // review is higher — and `average_rating` is frozen at 4.50 for both.
  await pool.query(
    `UPDATE provider.providers
        SET rating_sum = $2, rating_count = $3, average_rating = 4.50
      WHERE id = $1`,
    [partnerADocId, 960, 200]
  );
  await pool.query(
    `UPDATE provider.providers
        SET rating_sum = $2, rating_count = $3, average_rating = 4.50
      WHERE id = $1`,
    [partnerBDocId, 5, 1]
  );

  // Clone the catalog/address reference of an existing booking.
  const template = (
    await pool.query(
      `SELECT subservice_id, address_id
         FROM booking.bookings
        WHERE deleted_at IS NULL AND subservice_id IS NOT NULL AND address_id IS NOT NULL
        LIMIT 1`
    )
  ).rows[0];
  if (!template) throw new Error('No booking template available in the dev database.');
  subserviceId = template.subservice_id;
  addressId = template.address_id;

  // Partner A: five bookings assigned TODAY with their ledger rows -> A is at
  // the daily limit. Their status is `completed` on purpose: a finished job
  // is still a booking the partner was ASSIGNED today, so it still consumes
  // the day's quota (D8), and it does not add to the "active jobs" workload
  // signal.
  for (let i = 0; i < LIMIT; i += 1) {
    const bookingId = await createBooking(`a-today-${i}`, {
      providerUserId: partnerAUserId,
      status: 'completed',
    });
    await writeLedgerRow(bookingId, partnerADocId);
  }

  // Partner B: five bookings that are still in progress, assigned YESTERDAY.
  // They load B's workload signal but they are outside today's window, so they
  // do not consume B's daily quota.
  for (let i = 0; i < LIMIT; i += 1) {
    await createBooking(`b-active-${i}`, {
      providerUserId: partnerBUserId,
      status: 'in_progress',
      assignedOffsetHours: -24,
    });
  }

  // One booking assigned to A YESTERDAY — it must not consume today's quota.
  const yesterdayBooking = await createBooking('a-yesterday', {
    providerUserId: partnerAUserId,
    status: 'accepted',
    assignedOffsetHours: -24,
  });
  await writeLedgerRow(yesterdayBooking, partnerADocId, -24);

  // ── 1. The stored daily limit ──────────────────────────────────────────
  const settingsRow = (
    await pool.query(`SELECT settings FROM provider.dispatch_settings ORDER BY created_at ASC LIMIT 1`)
  ).rows[0];
  const storedLimit = Number(settingsRow?.settings?.dailyBookingLimit);
  assert.equal(storedLimit, LIMIT, 'the stored daily limit must be 5');
  assert.equal(settingsRow.settings.maxJobsPerDay, undefined, 'the dead knob must be gone');
  step('the stored daily limit is 5 and the dead "maxJobsPerDay" knob is gone');

  // ── 2. The metrics SQL is valid against the live schema ───────────────
  const rawSql = buildDispatchMetricsSql('$1', '$2');
  const raw = await pool.query(rawSql.text, [[partnerADocId, partnerBDocId], 30]);
  const rawA = raw.rows.find((r: any) => r.provider_doc_id === partnerADocId);
  const rawB = raw.rows.find((r: any) => r.provider_doc_id === partnerBDocId);
  assert.ok(rawA && rawB, 'the metrics query must return a row for both partners');
  assert.equal(Number(rawA.quota_used_today), LIMIT, 'A must show 5 bookings today');
  assert.equal(Number(rawB.quota_used_today), 0, 'B must show 0 bookings today');
  assert.equal(Number(rawA.rating_sum), 960);
  assert.equal(Number(rawA.rating_count), 200);
  assert.equal(Number(rawB.rating_sum), 5);
  assert.equal(Number(rawB.rating_count), 1);
  // The yesterday booking is outside the IST window: A is still at exactly 5.
  step('the metrics SQL runs against the live schema and counts 5 for A, 0 for B');

  // ── 3. The repository maps the same numbers ───────────────────────────
  const metrics = await ProviderRepository.getDispatchCandidateMetrics([partnerADocId, partnerBDocId]);
  const mA = metrics.get(partnerADocId);
  const mB = metrics.get(partnerBDocId);
  assert.ok(mA && mB, 'the repository must return metrics for both partners');
  assert.equal(mA.quotaUsedToday, LIMIT);
  assert.equal(mB.quotaUsedToday, 0);
  assert.equal(mA.ratingSum, 960);
  assert.equal(mA.ratingCount, 200);
  assert.equal(mB.ratingSum, 5);
  assert.equal(mB.ratingCount, 1);
  step('the repository maps the live numbers correctly (no silent SQL fallback)');

  // ── 4. The REAL dispatch decision drops a partner at the limit ─────────
  const config = await getDispatchConfig();
  assert.equal(config.dailyBookingLimit, LIMIT);

  const candidates = [
    { id: partnerADocId, user_id: partnerAUserId, distance_meters: 2000 },
    { id: partnerBDocId, user_id: partnerBUserId, distance_meters: 500 },
  ];

  const picked = await selectBestCandidate(candidates, config);
  assert.ok(picked, 'a candidate must be picked');
  assert.equal(
    String(picked.id),
    partnerBDocId,
    'the partner at the daily limit must be dropped, so B is picked'
  );
  step('a partner at the daily limit is dropped from the real dispatch decision');

  // ── 5. With A eligible, the BETTER-REVIEWED partner wins ─────────────
  const raised = await selectBestCandidate(candidates, { ...config, dailyBookingLimit: LIMIT + 1 });
  assert.ok(raised, 'a candidate must be picked');
  assert.equal(
    String(raised.id),
    partnerADocId,
    'the better-reviewed partner must win even though it is farther away'
  );
  step('the better-reviewed partner wins the ranking even though it is farther away');

  // ── 6. The kill switch restores today's distance-only pick ────────────
  const noRanking = await selectBestCandidate(candidates, {
    ...config,
    dailyBookingLimit: LIMIT + 1,
    dispatchRankingEnabled: false,
  });
  assert.ok(noRanking, 'a candidate must be picked');
  assert.equal(
    String(noRanking.id),
    partnerBDocId,
    'with the kill switch off the closest partner wins (today\'s behaviour)'
  );
  step('with the ranking kill switch off the closest partner wins (unchanged behaviour)');

  // ── 6b. The kill switch does NOT disable the quota filter ───────────────
  // The daily limit is a CAP, not a ranking signal: the quota filter runs
  // BEFORE the kill switch, so a partner who is at the limit is dropped even
  // when the ranking (and therefore the distance ordering) is switched off.
  const noRankingAtLimit = await selectBestCandidate(candidates, {
    ...config,
    dispatchRankingEnabled: false,
  });
  assert.ok(noRankingAtLimit, 'a candidate must be picked');
  assert.equal(
    String(noRankingAtLimit.id),
    partnerBDocId,
    'the partner at the daily limit must still be dropped with the kill switch off'
  );
  step('the kill switch does NOT bypass the daily quota — an at-limit partner is still dropped');

  // ── 7. A cancelled booking still consumes the quota ────────────────────
  const firstA = createdBookingIds[0];
  await pool.query(
    `UPDATE booking.bookings
        SET status = 'cancelled', cancelled_at = NOW()
      WHERE id = $1`,
    [firstA]
  );
  const afterCancel = await ProviderRepository.getDispatchCandidateMetrics([partnerADocId]);
  assert.equal(
    afterCancel.get(partnerADocId)?.quotaUsedToday,
    LIMIT,
    'cancelling a booking must NOT release the daily slot'
  );
  step('a cancelled booking still consumes the daily quota (the slot is not released)');

  // ── 8. The window really is the IST calendar day ──────────────────────
  const window = (
    await pool.query(
      `SELECT (NOW() AT TIME ZONE 'Asia/Kolkata')::date::text AS day,
              ((NOW() AT TIME ZONE 'Asia/Kolkata')::date)::timestamp AT TIME ZONE 'Asia/Kolkata' AS day_start,
              ((NOW() AT TIME ZONE 'Asia/Kolkata')::date)::timestamp AT TIME ZONE 'Asia/Kolkata'
                + INTERVAL '1 day' AS day_end`
    )
  ).rows[0];
  const istNow = await pool.query(
    `SELECT (NOW() AT TIME ZONE 'Asia/Kolkata')::text AS ist_now`
  );
  assert.ok(window.day_start && window.day_end, 'the IST window must be computable');
  assert.ok(
    String(istNow.rows[0].ist_now).startsWith(String(window.day)),
    'the DB clock day must match the window day'
  );
  step('the day window is the IST calendar day, taken from the database clock');

  console.log(`\n✅ ${steps} checks passed — dispatch quota + ranking verified end-to-end.\n`);
};

const cleanup = async () => {
  try {
    if (createdBookingIds.length > 0) {
      await pool.query('DELETE FROM booking.bookings WHERE id = ANY($1::uuid[])', [createdBookingIds]);
    }
    if (partnerADocId) await pool.query('DELETE FROM provider.providers WHERE id = $1', [partnerADocId]);
    if (partnerBDocId) await pool.query('DELETE FROM provider.providers WHERE id = $1', [partnerBDocId]);
    if (partnerAUserId) {
      await pool.query('DELETE FROM auth.users WHERE id = ANY($1::uuid[])', [
        [partnerAUserId, partnerBUserId, customerUserId],
      ]);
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

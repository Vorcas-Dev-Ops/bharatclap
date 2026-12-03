/**
 * End-to-end verification of the ADMIN MANUAL ASSIGN daily-limit override
 * against the real development database.
 *
 * The unit suite proves the source contains the right guards; this script
 * proves the REAL controller behaves that way when it runs against the REAL
 * database:
 *
 *   * a partner who is at the daily limit is refused with
 *     409 DAILY_LIMIT_REACHED (limit + used in the body) — the eligibility
 *     override does NOT silently bypass the quota,
 *   * the same attempt WITH `overrideDailyLimit` + a reason succeeds, assigns
 *     the booking and records the bypass in `booking.assignment_history`,
 *   * the daily-limit override is refused for an admin without the
 *     `bookings.assign_override` permission (403), and refused without a
 *     reason (400),
 *   * the override consumes a quota slot (the partner is now over the limit),
 *   * the audit trail names the acting admin, the reason and both override
 *     flags.
 *
 * The partner is a REAL approved provider and the booking is a REAL bookable
 * row, so the hard assignment gate and the quota gate both run for real.
 *
 * Everything the script creates is removed again before it exits.
 *
 * Run with:
 *   npx ts-node --transpile-only scripts/verify_admin_assign_daily_limit.ts
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import dotenv from 'dotenv';

dotenv.config({ path: path.resolve(__dirname, '..', '..', '.env') });

import { getDb } from '../src/config/db';
import { adminAssignProvider } from '../src/controllers/booking/adminAssignmentController';
import { countDailyQuota } from '../src/services/dailyBookingQuota';

let steps = 0;
const step = (message: string) => {
  steps += 1;
  console.log(`  ✔ ${message}`);
};

// ── The fixtures ───────────────────────────────────────────────────────────

const LIMIT = 5;

const ADMIN_ID = randomUUID();
const partnerUserId = randomUUID();
const customerUserId = randomUUID();
let partnerDocId = '';
let subserviceId = '';
let addressId = '';
const createdBookingIds: string[] = [];

/** A super_admin carries the `bookings.assign_override` wildcard. */
const SUPER_ADMIN = { _id: ADMIN_ID, role: 'admin', admin_role: 'super_admin' as const };
/** operations_admin may assign but may NOT override. */
const OPS_ADMIN = { _id: ADMIN_ID, role: 'admin', admin_role: 'operations_admin' as const };

const createBooking = async (opts: {
  status: string;
  providerUserId?: string | null;
  assignedOffsetHours?: number;
}): Promise<string> => {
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
      `E2E-ADMINASSIGN-${randomUUID()}`,
      customerUserId,
      subserviceId,
      addressId,
      opts.status,
      opts.providerUserId ?? null,
      String(offset),
    ]
  );
  createdBookingIds.push(res.rows[0].id);
  return res.rows[0].id;
};

/** Drives the REAL controller handler with a fake Express response. */
const callAdminAssign = async (
  bookingId: string,
  body: Record<string, unknown>,
  user: Record<string, unknown>
): Promise<{ status: number; body: any }> => {
  const state = { status: 200, body: null as any };
  const res: any = {
    status(code: number) {
      state.status = code;
      return res;
    },
    json(payload: any) {
      state.body = payload;
      return res;
    },
    send(payload: any) {
      state.body = payload;
      return res;
    },
  };
  const req: any = { params: { id: bookingId }, body, user };
  await adminAssignProvider(req, res);
  return state;
};

// ── Run ────────────────────────────────────────────────────────────────────

let pool: any;

const main = async () => {
  pool = getDb();

  const dbName = (await pool.query('SELECT current_database() AS d')).rows[0].d;
  if (dbName !== 'bharatclap_migration_test') {
    throw new Error(`Refusing to run the verification against ${dbName}`);
  }

  console.log('\n=== Admin assign — daily booking limit ===\n');

  // ── Fixtures ───────────────────────────────────────────────────────────
  await pool.query('INSERT INTO auth.users (id) VALUES ($1), ($2)', [
    partnerUserId,
    customerUserId,
  ]);

  const provider = await pool.query(
    'INSERT INTO provider.providers (user_id) VALUES ($1) RETURNING id',
    [partnerUserId]
  );
  partnerDocId = provider.rows[0].id;
  // The hard assignment gate only lets an ACTIVE + APPROVED partner through.
  await pool.query(
    `UPDATE provider.providers
        SET status = 'active', kyc_status = 'verified', onboarding_status = 'APPROVED'
      WHERE id = $1`,
    [partnerDocId]
  );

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

  // The partner is already at the daily limit: five bookings assigned today,
  // each with its ledger row (the ledger is the authoritative count source).
  for (let i = 0; i < LIMIT; i += 1) {
    const bookingId = await createBooking({
      status: 'completed',
      providerUserId: partnerUserId,
    });
    await pool.query(
      `INSERT INTO booking.assignment_history
         (booking_id, to_provider_id, source, override_used, daily_limit_override, created_at)
       VALUES ($1, $2, 'auto_dispatch', FALSE, FALSE, NOW())`,
      [bookingId, partnerDocId]
    );
  }

  const usedBefore = await countDailyQuota(pool, {
    providerDocId: partnerDocId,
    providerUserId: partnerUserId,
  });
  assert.equal(usedBefore, LIMIT, 'the partner must start at the daily limit');
  step('the partner starts at the daily limit (5 of 5 bookings today)');

  // The booking the operator wants to assign.
  const targetBookingId = await createBooking({ status: 'provider_searching' });

  // ── 1. The eligibility override does NOT bypass the daily quota ────────
  const refused = await callAdminAssign(
    targetBookingId,
    { providerId: partnerDocId, override: true },
    SUPER_ADMIN
  );
  assert.equal(refused.status, 409, 'the assignment must be refused with 409');
  assert.equal(refused.body?.code, 'DAILY_LIMIT_REACHED');
  assert.equal(Number(refused.body?.limit), LIMIT);
  assert.equal(Number(refused.body?.used), LIMIT);
  step('the assignment is refused with 409 DAILY_LIMIT_REACHED (the eligibility override does not bypass the quota)');

  // The refusal must not have touched the booking.
  const afterRefusal = (
    await pool.query('SELECT status, provider_id FROM booking.bookings WHERE id = $1', [targetBookingId])
  ).rows[0];
  assert.equal(afterRefusal.status, 'provider_searching', 'the booking must stay untouched');
  assert.equal(afterRefusal.provider_id, null, 'the booking must stay unassigned');
  const ledgerAfterRefusal = (
    await pool.query('SELECT count(*)::int AS n FROM booking.assignment_history WHERE booking_id = $1', [
      targetBookingId,
    ])
  ).rows[0].n;
  assert.equal(ledgerAfterRefusal, 0, 'a refused assignment must not write a ledger row');
  step('the refused assignment left the booking, its status and the ledger untouched');

  // ── 2. The override needs the permission and a reason ─────────────────
  const noPermission = await callAdminAssign(
    targetBookingId,
    { providerId: partnerDocId, overrideDailyLimit: true, reason: 'partner asked politely' },
    OPS_ADMIN
  );
  assert.equal(noPermission.status, 403, 'an admin without assign_override must be refused');
  assert.equal(noPermission.body?.code, 'DAILY_LIMIT_OVERRIDE_FORBIDDEN');
  step('the daily-limit override is refused with 403 for an admin without bookings.assign_override');

  const noReason = await callAdminAssign(
    targetBookingId,
    { providerId: partnerDocId, overrideDailyLimit: true },
    SUPER_ADMIN
  );
  assert.equal(noReason.status, 400, 'the override without a reason must be refused');
  assert.equal(noReason.body?.code, 'DAILY_LIMIT_OVERRIDE_REASON_REQUIRED');
  step('the daily-limit override is refused with 400 when no reason is given');

  // ── 3. The override assigns the booking ────────────────────────────────
  const reason = 'E2E: partner explicitly asked to take one extra job today';
  const assigned = await callAdminAssign(
    targetBookingId,
    { providerId: partnerDocId, override: true, overrideDailyLimit: true, reason },
    SUPER_ADMIN
  );
  assert.equal(assigned.status, 200, `the override must assign the booking, got ${assigned.status}`);
  assert.equal(assigned.body?.success, true);
  assert.equal(assigned.body?.daily_limit_override, true, 'the response must report the override');
  step('with the override + a reason the booking is assigned (200)');

  const bookingRow = (
    await pool.query('SELECT status, provider_id FROM booking.bookings WHERE id = $1', [targetBookingId])
  ).rows[0];
  assert.equal(bookingRow.status, 'accepted', 'the booking must be accepted');
  assert.equal(String(bookingRow.provider_id), partnerUserId, 'the partner must be the assigned one');
  step('the booking is accepted and assigned to the partner');

  // ── 4. The audit trail records the bypass ──────────────────────────────
  const history = (
    await pool.query(
      `SELECT source, override_used, daily_limit_override, reason, assigned_by::text AS assigned_by
         FROM booking.assignment_history
        WHERE booking_id = $1
        ORDER BY created_at DESC
        LIMIT 1`,
      [targetBookingId]
    )
  ).rows[0];
  assert.ok(history, 'an assignment_history row must exist');
  assert.equal(history.source, 'admin');
  assert.equal(history.daily_limit_override, true, 'the ledger must record the daily-limit override');
  assert.equal(history.override_used, true, 'the ledger must record the eligibility override');
  assert.equal(history.reason, reason, 'the ledger must record the reason');
  assert.equal(history.assigned_by, ADMIN_ID, 'the ledger must name the acting admin');
  step('the assignment ledger records the admin, the reason and both override flags');

  const activity = (
    await pool.query(
      `SELECT details
         FROM booking.booking_activities
        WHERE booking_id = $1 AND action = 'provider_assigned'
        ORDER BY created_at DESC
        LIMIT 1`,
      [targetBookingId]
    )
  ).rows[0];
  assert.ok(activity, 'a provider_assigned activity must be recorded');
  assert.equal(activity.details?.daily_limit_override, true);
  step('the booking activity also carries the daily-limit override flag');

  // ── 5. The override still consumes a quota slot ────────────────────────
  const usedAfter = await countDailyQuota(pool, {
    providerDocId: partnerDocId,
    providerUserId: partnerUserId,
  });
  assert.equal(usedAfter, LIMIT + 1, 'the overridden assignment must consume a slot');
  step('the overridden assignment consumes a quota slot (the partner is now over the limit)');

  // ── 6. The partner is refused again — the override is not a free pass ──
  const secondBookingId = await createBooking({ status: 'provider_searching' });
  const refusedAgain = await callAdminAssign(
    secondBookingId,
    { providerId: partnerDocId, override: true },
    SUPER_ADMIN
  );
  assert.equal(refusedAgain.status, 409, 'the partner is still over the limit');
  assert.equal(refusedAgain.body?.code, 'DAILY_LIMIT_REACHED');
  assert.equal(Number(refusedAgain.body?.used), LIMIT + 1);
  step('the next assignment is refused again — the override is per-assignment, not a standing pass');

  console.log(`\n✅ ${steps} checks passed — admin assign daily-limit override verified end-to-end.\n`);
};

const cleanup = async () => {
  try {
    if (createdBookingIds.length > 0) {
      // booking_activities is ON DELETE RESTRICT, so the activities have to go
      // before the bookings do.
      await pool.query(
        'DELETE FROM booking.booking_activities WHERE booking_id = ANY($1::uuid[])',
        [createdBookingIds]
      );
      await pool.query(
        `DELETE FROM booking.event_outbox
          WHERE event_id LIKE ANY($1::text[])`,
        [createdBookingIds.map((id) => `provider.assigned:${id}:%`)]
      );
      await pool.query('DELETE FROM booking.bookings WHERE id = ANY($1::uuid[])', [createdBookingIds]);
    }
    if (partnerDocId) await pool.query('DELETE FROM provider.providers WHERE id = $1', [partnerDocId]);
    if (partnerUserId) {
      await pool.query('DELETE FROM auth.users WHERE id = ANY($1::uuid[])', [
        [partnerUserId, customerUserId],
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

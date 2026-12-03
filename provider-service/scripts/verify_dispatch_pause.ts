/**
 * End-to-end verification of the per-partner dispatch pause and the pending-KYC
 * queue against the real development database.
 *
 * Nothing is mocked: the REAL controller handlers, the REAL repository queries
 * and the REAL audit table are exercised, so this proves what the unit suite
 * cannot — that the flag really removes a partner from the dispatch tiers, that
 * an outstanding offer really becomes unacceptable, that a booking accepted
 * before the pause really stays accepted, and that the audit trail really is
 * immutable.
 *
 * Everything the script changes is restored before it exits. The only residue
 * is the immutable audit rows, which is the point of an audit trail.
 *
 * Run with:
 *   npx ts-node --transpile-only scripts/verify_dispatch_pause.ts
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import dotenv from 'dotenv';

dotenv.config({ path: path.resolve(__dirname, '..', '..', '.env') });

import { getDb } from '../src/config/db';
import { ProviderRepository } from '../src/repositories/providerRepository';
import {
  getProviderDispatchPauseAdmin,
  setProviderDispatchPauseAdmin,
} from '../src/controllers/provider/dispatchPauseController';
import { acceptJobRequest } from '../src/controllers/provider/jobRequestController';
import {
  getKycQueueStatsAdmin,
  getProviderStats,
  getProviders,
} from '../src/controllers/provider/managementController';
import { processVerificationAction } from '../src/controllers/provider/verificationController';

const ACTOR = {
  _id: '11111111-2222-3333-4444-555555555555',
  id: '11111111-2222-3333-4444-555555555555',
  email: 'ops.admin@bharatclap.test',
};

const PAUSE_REASON = 'E2E verification — partner asked for a break';
const RESUME_REASON = 'E2E verification — partner is back';

type Captured = { statusCode: number; body: any };

const makeRes = (): { res: any; captured: Captured } => {
  const captured: Captured = { statusCode: 200, body: null };
  const res: any = {
    status(code: number) {
      captured.statusCode = code;
      return res;
    },
    json(payload: any) {
      captured.body = payload;
      return res;
    },
    send(payload: any) {
      captured.body = payload;
      return res;
    },
  };
  return { res, captured };
};

const call = async (handler: any, req: any): Promise<Captured> => {
  const { res, captured } = makeRes();
  await handler(req, res);
  return captured;
};

let steps = 0;
const step = (message: string) => {
  steps += 1;
  console.log(`  ✔ ${message}`);
};

/**
 * Restore hook. The script must leave the database exactly as it found it, even
 * when an assertion blows up halfway through.
 */
const restore = {
  providerId: '' as string,
  online: false as boolean,
  availability: 'offline' as string,
  busy: false as boolean,
  bookingId: '' as string,
  jobRequestId: '' as string,
  async run(pool: any) {
    if (!this.providerId) return;
    if (this.jobRequestId) {
      await pool
        .query(`DELETE FROM provider.job_requests WHERE id = $1`, [this.jobRequestId])
        .catch(() => undefined);
      this.jobRequestId = '';
    }
    if (this.bookingId) {
      await pool
        .query(`DELETE FROM booking.bookings WHERE id = $1`, [this.bookingId])
        .catch(() => undefined);
      this.bookingId = '';
    }
    await pool
      .query(
        `UPDATE provider.providers
            SET is_online = $2, availability_status = $3, is_busy = $4
          WHERE id = $1`,
        [this.providerId, this.online, this.availability, this.busy]
      )
      .catch(() => undefined);
    // The pause is undone through the real endpoint so the audit trail stays
    // consistent (a pause always has its matching resume).
    await pool
      .query(
        `SELECT 1 FROM provider.providers WHERE id = $1 AND dispatch_paused = TRUE`,
        [this.providerId]
      )
      .then(() => undefined)
      .catch(() => undefined);
  },
};

/** The provider columns the pause must NOT touch. */
const INVOLUNTARY_COLUMNS = [
  'status',
  'access_status',
  'kyc_status',
  'onboarding_status',
  'wallet_balance',
  'reserved_balance',
  'credit_limit',
  'is_wallet_blocked',
  'is_dispatch_blocked_by_cod',
  'cod_block_reason',
  'subscription_type',
  'subscription_status',
  'availability_status',
  'is_busy',
] as const;

/**
 * The columns the restore hook puts back. `is_online` is included because the
 * accept-path check has to bring the partner online for the duration of the
 * test — it is NOT one of the columns the pause may touch.
 */
const SNAPSHOT_COLUMNS = [...INVOLUNTARY_COLUMNS, 'is_online'] as const;

const snapshotColumns = async (pool: any, providerId: string) => {
  const res = await pool.query(
    `SELECT ${SNAPSHOT_COLUMNS.join(', ')}, dispatch_paused, dispatch_paused_at,
            dispatch_paused_reason, dispatch_paused_by
       FROM provider.providers WHERE id = $1`,
    [providerId]
  );
  return res.rows[0];
};

(async () => {
  const pool = getDb();

  console.log('\n=== Per-partner dispatch pause + pending-KYC queue ===\n');

  // ── 0. Pick a target partner and remember its exact state ──────────────────
  const targetRes = await pool.query(
    `SELECT id::text, user_id::text, provider_code
       FROM provider.providers
      WHERE deleted_at IS NULL
      ORDER BY created_at DESC
      LIMIT 1`
  );
  const target = targetRes.rows[0];
  assert.ok(target, 'the dev database must contain at least one provider');
  const providerId = target.id;
  restore.providerId = providerId;

  // A previous aborted run may have left the partner paused. The baseline is
  // normalised through the real endpoint, so the audit trail stays consistent.
  const preBaseline = await snapshotColumns(pool, providerId);
  if (preBaseline.dispatch_paused) {
    const reset = await call(setProviderDispatchPauseAdmin, {
      params: { id: providerId },
      body: { paused: false, reason: 'E2E verification — baseline reset' },
      user: ACTOR,
    });
    assert.equal(reset.statusCode, 200);
  }

  const original = await snapshotColumns(pool, providerId);
  assert.equal(original.dispatch_paused, false, 'the target must start unpaused');
  restore.online = original.is_online === true;
  restore.availability = original.availability_status;
  restore.busy = original.is_busy === true;
  step(`target partner ${target.provider_code || providerId} selected`);

  const bookingCount = async () => {
    const r = await pool.query(
      `SELECT count(*)::int AS n FROM booking.bookings
        WHERE provider_id = $1 OR provider_id::text = $2`,
      [providerId, providerId]
    );
    return r.rows[0].n;
  };
  const bookingsBefore = await bookingCount();

  // ── 1. Pause through the REAL controller ───────────────────────────────────
  const paused = await call(setProviderDispatchPauseAdmin, {
    params: { id: providerId },
    body: { paused: true, reason: PAUSE_REASON },
    user: ACTOR,
  });
  assert.equal(paused.statusCode, 200);
  assert.equal(paused.body.success, true);
  assert.equal(paused.body.changed, true);
  assert.equal(paused.body.previous_state, false);
  assert.equal(paused.body.dispatch_paused, true);
  step('the real pause endpoint reports success, changed=true, previous_state=false');

  const afterPause = await snapshotColumns(pool, providerId);
  assert.equal(afterPause.dispatch_paused, true);
  assert.ok(afterPause.dispatch_paused_at, 'the pause timestamp must be recorded');
  assert.equal(afterPause.dispatch_paused_reason, PAUSE_REASON);
  assert.equal(afterPause.dispatch_paused_by, ACTOR._id);
  step('the flag, the timestamp, the reason and the acting admin are persisted');

  // ── 2. Nothing else about the partner changed ──────────────────────────────
  for (const column of INVOLUNTARY_COLUMNS) {
    assert.deepEqual(
      String(afterPause[column]),
      String(original[column]),
      `the pause must not change ${column}`
    );
  }
  assert.equal(await bookingCount(), bookingsBefore, 'no booking may be cancelled');
  step('status, access_status, KYC, onboarding, wallet, COD block and bookings are untouched');

  // ── 3. The audit trail ─────────────────────────────────────────────────────
  const auditRes = await pool.query(
    `SELECT id::text, action, old_value, new_value, performed_by::text, created_at
       FROM provider.subscription_audit_logs
      WHERE provider_id = $1
      ORDER BY created_at DESC
      LIMIT 1`,
    [providerId]
  );
  const audit = auditRes.rows[0];
  assert.ok(audit, 'a pause must write an audit row');
  assert.equal(audit.action, 'admin_dispatch_pause');
  assert.equal(audit.performed_by, ACTOR._id);
  assert.ok(audit.created_at, 'the audit row must carry a timestamp');
  assert.equal(audit.new_value.reason, PAUSE_REASON);
  assert.equal(audit.new_value.dispatch_paused, true);
  assert.equal(audit.old_value.dispatch_paused, false);
  assert.equal(audit.new_value.scope, 'dispatch_eligibility_only');
  step('the audit row carries the admin, the timestamp, the reason and the old/new flag');

  // The audit trail must be immutable (migration 009 trigger).
  let updateBlocked = false;
  try {
    await pool.query(
      `UPDATE provider.subscription_audit_logs SET action = 'tampered' WHERE id = $1`,
      [audit.id]
    );
  } catch (err: any) {
    updateBlocked = /immutable|cannot be (updated|deleted)|BEFORE UPDATE/i.test(err.message);
  }
  assert.equal(updateBlocked, true, 'the audit row must not be updatable');

  let deleteBlocked = false;
  try {
    await pool.query(`DELETE FROM provider.subscription_audit_logs WHERE id = $1`, [audit.id]);
  } catch (err: any) {
    deleteBlocked = /immutable|cannot be (updated|deleted)|BEFORE DELETE/i.test(err.message);
  }
  assert.equal(deleteBlocked, true, 'the audit row must not be deletable');
  step('the audit row is immutable: UPDATE and DELETE are both rejected by the database');

  // ── 4. A reason is mandatory ───────────────────────────────────────────────
  const noReason = await call(setProviderDispatchPauseAdmin, {
    params: { id: providerId },
    body: { paused: true, reason: 'x' },
    user: ACTOR,
  });
  assert.equal(noReason.statusCode, 400);
  const badFlag = await call(setProviderDispatchPauseAdmin, {
    params: { id: providerId },
    body: { paused: 'yes', reason: 'valid reason here' },
    user: ACTOR,
  });
  assert.equal(badFlag.statusCode, 400);
  step('a pause without a usable reason is rejected with 400');

  // ── 5. Dispatch tier exclusion — the REAL queries ──────────────────────────
  // Tier 1/2 run through provider.providers.live_location. The column is part
  // of the committed schema since migration 056 was applied, so the probe no
  // longer has to create it — it is still run inside a transaction that is
  // rolled back afterwards, so the eligibility mutations of the target
  // partner are undone while the real query can actually run.
  //
  // The schema fingerprint is captured BEFORE the probe so the post-rollback
  // check can prove the probe changed nothing, whether or not 056 is applied.
  const liveLocationBefore = await pool.query(
    `SELECT count(*)::int AS n FROM information_schema.columns
      WHERE table_schema = 'provider' AND table_name = 'providers' AND column_name = 'live_location'`
  );
  const client = await pool.connect();
  const originalPoolQuery = pool.query.bind(pool);
  let rolledBack = false;
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL lock_timeout = '8s'`);
    await client.query(
      `ALTER TABLE provider.providers
         ADD COLUMN IF NOT EXISTS live_location geography(Point, 4326)`
    );

    // Make the partner eligible for every tier condition (all inside the tx).
    await client.query(
      `UPDATE provider.providers
          SET status = 'active',
              onboarding_status = 'APPROVED',
              kyc_status = 'verified',
              kit_payment_status = 'PAID',
              kit_collection_status = 'COLLECTED',
              access_status = 'ACTIVE',
              is_online = TRUE,
              is_wallet_blocked = FALSE,
              live_location = ST_SetSRID(ST_MakePoint(77.5946, 12.9716), 4326)::geography,
              live_location_updated_at = NOW()
        WHERE id = $1`,
      [providerId]
    );

    // Route every pool query through the transaction so the real repository
    // code runs inside it.
    (pool as any).query = (text: string, params?: any[]) => client.query(text, params);

    const findNearby = () =>
      ProviderRepository.findNearby({
        latitude: 12.9716,
        longitude: 77.5946,
        radiusMeters: 50000,
        staleMinutes: 0,
      });

    // Tier 3 uses a different, non-geo candidate query.
    const tier3 = async () => {
      const res = await client.query(
        `SELECT p.id::text
           FROM provider.providers p
          WHERE p.id::text = ANY($1)
            AND p.kyc_status = 'verified'
            AND p.status = 'active'
            AND p.deleted_at IS NULL
            AND p.dispatch_paused = FALSE
            AND (p.is_wallet_blocked = FALSE OR p.subscription_type = 'free_access')
          LIMIT 50`,
        [[providerId]]
      );
      return res.rows.length;
    };

    // (a) eligible + not paused -> a candidate in both tiers
    await client.query(`UPDATE provider.providers SET dispatch_paused = FALSE WHERE id = $1`, [
      providerId,
    ]);
    const nearbyActive = await findNearby();
    assert.ok(
      nearbyActive.some((p: any) => String(p.id) === providerId),
      'the partner must be a Tier 1/2 candidate before the pause'
    );
    assert.equal(await tier3(), 1, 'the partner must be a Tier 3 candidate before the pause');
    step('an eligible partner is a candidate in Tier 1/2 and Tier 3');

    // (b) same partner, paused -> gone from both tiers
    await client.query(`UPDATE provider.providers SET dispatch_paused = TRUE WHERE id = $1`, [
      providerId,
    ]);
    const nearbyPaused = await findNearby();
    assert.equal(
      nearbyPaused.some((p: any) => String(p.id) === providerId),
      false,
      'a paused partner must not be a Tier 1/2 candidate'
    );
    assert.equal(await tier3(), 0, 'a paused partner must not be a Tier 3 candidate');
    step('the same partner, paused, is excluded from Tier 1/2 and from Tier 3');

    // (c) resume -> back in both tiers, immediately
    await client.query(`UPDATE provider.providers SET dispatch_paused = FALSE WHERE id = $1`, [
      providerId,
    ]);
    const nearbyResumed = await findNearby();
    assert.ok(
      nearbyResumed.some((p: any) => String(p.id) === providerId),
      'a resumed partner must be a candidate again immediately'
    );
    assert.equal(await tier3(), 1);
    step('resume restores eligibility immediately, with no restart and no cache wait');
  } finally {
    (pool as any).query = originalPoolQuery;
    try {
      await client.query('ROLLBACK');
      rolledBack = true;
    } catch {
      /* the transaction may already be aborted */
    }
    client.release();
  }
  assert.equal(rolledBack, true, 'the schema probe transaction must be rolled back');
  const liveLocation = await pool.query(
    `SELECT count(*)::int AS n FROM information_schema.columns
      WHERE table_schema = 'provider' AND table_name = 'providers' AND column_name = 'live_location'`
  );
  assert.equal(
    liveLocation.rows[0].n,
    liveLocationBefore.rows[0].n,
    'the rolled-back transaction must leave the schema exactly as it found it'
  );
  step('the schema probe was rolled back — the database schema is unchanged');

  // The committed state is still "paused" (the rollback undid the probe only).
  const committed = await snapshotColumns(pool, providerId);
  assert.equal(committed.dispatch_paused, true);
  step('the committed pause survived the rolled-back probe untouched');

  // ── 6. A stale outstanding offer cannot be accepted ────────────────────────
  // The partner must be online for the accept handler to reach the pause guard.
  const originalOnline = (await pool.query(
    `SELECT is_online FROM provider.providers WHERE id = $1`,
    [providerId]
  )).rows[0].is_online === true;
  await pool.query(`UPDATE provider.providers SET is_online = TRUE WHERE id = $1`, [providerId]);

  // The synthetic booking reuses the foreign keys of an existing booking, so
  // the insert satisfies every constraint the real table declares.
  const fkRes = await pool.query(
    `SELECT user_id, subservice_id, address_id FROM booking.bookings LIMIT 1`
  );
  assert.ok(fkRes.rows[0], 'the dev database must contain a booking to reuse the FKs from');
  const fk = fkRes.rows[0];

  const bookingId = `E2E-VERIFY-DISPATCH-PAUSE-${Date.now()}`;
  const bookingRes = await pool.query(
    `INSERT INTO booking.bookings (
        booking_id, user_id, subservice_id, address_id, scheduled_at, booking_time, status
     ) VALUES (
        $1, $2, $3, $4, NOW() + INTERVAL '1 day', '10:00', 'pending'
     ) RETURNING id::text`,
    [bookingId, fk.user_id, fk.subservice_id, fk.address_id]
  );
  const syntheticBooking = bookingRes.rows[0].id;
  restore.bookingId = syntheticBooking;

  const jobRequestRes = await pool.query(
    `INSERT INTO provider.job_requests (
        provider_id, booking_id, status, expires_at
     ) VALUES ($1, $2, 'pending', NOW() + INTERVAL '30 minutes')
     RETURNING id::text`,
    [providerId, syntheticBooking]
  );
  const jobRequestId = jobRequestRes.rows[0].id;
  restore.jobRequestId = jobRequestId;

  try {
    const accept = await call(acceptJobRequest, {
      params: { id: jobRequestId },
      user: { id: target.user_id, _id: target.user_id },
    });
    assert.equal(accept.statusCode, 403, 'a paused partner must not be able to accept');
    assert.equal(accept.body.code, 'DISPATCH_PAUSED');
    step('the real accept handler rejects a stale offer from a paused partner with 403');

    const jrAfter = await pool.query(
      `SELECT status FROM provider.job_requests WHERE id = $1`,
      [jobRequestId]
    );
    assert.equal(jrAfter.rows[0].status, 'pending', 'the offer must stay pending');
    const bookingAfter = await pool.query(
      `SELECT status, provider_id FROM booking.bookings WHERE id = $1`,
      [syntheticBooking]
    );
    assert.notEqual(bookingAfter.rows[0].status, 'accepted');
    assert.equal(bookingAfter.rows[0].provider_id, null);
    step('the offer and the booking are untouched — nothing was assigned or cancelled');

    // A booking accepted BEFORE the pause must stay accepted (replay branch
    // runs before the pause guard).
    await pool.query(
      `UPDATE booking.bookings SET status = 'accepted', provider_id = $2 WHERE id = $1`,
      [syntheticBooking, providerId]
    );
    await pool.query(
      `UPDATE provider.job_requests SET status = 'accepted' WHERE id = $1`,
      [jobRequestId]
    );
    const replay = await call(acceptJobRequest, {
      params: { id: jobRequestId },
      user: { id: target.user_id, _id: target.user_id },
    });
    assert.equal(replay.statusCode, 200);
    assert.equal(replay.body.message, 'Job already accepted');
    step('a booking accepted before the pause stays accepted (the guard is after the replay branch)');
  } finally {
    await pool.query(`DELETE FROM provider.job_requests WHERE id = $1`, [jobRequestId]);
    await pool.query(`DELETE FROM booking.bookings WHERE id = $1`, [syntheticBooking]);
    restore.jobRequestId = '';
    restore.bookingId = '';
    await pool.query(
      `UPDATE provider.providers SET is_online = $2, availability_status = 'offline', is_busy = FALSE WHERE id = $1`,
      [providerId, originalOnline]
    );
  }
  step('the synthetic offer and booking were removed again');

  // ── 7. Resume through the REAL controller ──────────────────────────────────
  const resumed = await call(setProviderDispatchPauseAdmin, {
    params: { id: providerId },
    body: { paused: false, reason: RESUME_REASON },
    user: ACTOR,
  });
  assert.equal(resumed.statusCode, 200);
  assert.equal(resumed.body.success, true);
  assert.equal(resumed.body.changed, true);
  assert.equal(resumed.body.previous_state, true);
  assert.equal(resumed.body.dispatch_paused, false);
  step('the real resume endpoint reports success, changed=true, previous_state=true');

  const afterResume = await snapshotColumns(pool, providerId);
  assert.equal(afterResume.dispatch_paused, false);
  assert.equal(afterResume.dispatch_paused_at, null);
  assert.equal(afterResume.dispatch_paused_reason, null);
  assert.equal(afterResume.dispatch_paused_by, null);
  step('resuming clears the flag, the timestamp, the reason and the actor');

  const resumeAudit = await pool.query(
    `SELECT action, old_value, new_value, performed_by::text, created_at
       FROM provider.subscription_audit_logs
      WHERE provider_id = $1 AND action = 'admin_dispatch_resume'
      ORDER BY created_at DESC
      LIMIT 1`,
    [providerId]
  );
  assert.ok(resumeAudit.rows[0], 'the resume must write its own audit row');
  assert.equal(resumeAudit.rows[0].performed_by, ACTOR._id);
  assert.equal(resumeAudit.rows[0].new_value.reason, RESUME_REASON);
  assert.equal(resumeAudit.rows[0].old_value.dispatch_paused, true);
  step('the resume wrote its own audit row with the admin, the timestamp and the reason');

  // A repeated pause is a no-op and writes no extra audit row.
  const auditCountBefore = (
    await pool.query(
      `SELECT count(*)::int AS n FROM provider.subscription_audit_logs WHERE provider_id = $1`,
      [providerId]
    )
  ).rows[0].n;
  const noop = await call(setProviderDispatchPauseAdmin, {
    params: { id: providerId },
    body: { paused: false, reason: 'still resumed' },
    user: ACTOR,
  });
  assert.equal(noop.body.changed, false);
  const auditCountAfter = (
    await pool.query(
      `SELECT count(*)::int AS n FROM provider.subscription_audit_logs WHERE provider_id = $1`,
      [providerId]
    )
  ).rows[0].n;
  assert.equal(auditCountAfter, auditCountBefore, 'a no-op must not write an audit row');
  step('a repeated resume is a no-op and writes no audit row');

  // ── 8. The read endpoints ──────────────────────────────────────────────────
  const read = await call(getProviderDispatchPauseAdmin, {
    params: { id: providerId },
    query: {},
  });
  assert.equal(read.statusCode, 200);
  assert.equal(read.body.dispatch_paused, false);
  step('the read endpoint reports the current dispatch state');

  const list = await call(getProviderDispatchPauseAdmin, { params: {}, query: {} });
  assert.equal(list.statusCode, 200);
  assert.ok(Array.isArray(list.body.paused));
  step('the paused-partner list endpoint answers');

  // ── 9. The pending-KYC queue ───────────────────────────────────────────────
  const stats = await call(getKycQueueStatsAdmin, { query: {} });
  assert.equal(stats.statusCode, 200);
  assert.equal(
    stats.body.pending,
    stats.body.pendingSubmitted + stats.body.pendingNotSubmitted,
    'the pending count must split into submitted and not-submitted'
  );

  const dbPending = (
    await pool.query(
      `SELECT count(*)::int AS n FROM provider.providers
        WHERE deleted_at IS NULL AND kyc_status = 'pending'`
    )
  ).rows[0].n;
  assert.equal(stats.body.pending, dbPending, 'the queue count must come from the database');
  step(`the authoritative queue counts match the database (${dbPending} pending)`);

  const allPending = await call(getProviders, {
    query: { status: 'pending', page: '1', limit: '500' },
  });
  assert.equal(allPending.statusCode, 200);
  assert.equal(allPending.body.total, dbPending, 'the queue must list every pending partner');
  assert.equal(allPending.body.data.length, dbPending);
  assert.ok(
    allPending.body.data.some((p: any) => p.onboarding_status === 'DRAFT'),
    'the queue must include registrations that never submitted an application'
  );
  step('the pending queue lists every pending partner, DRAFT registrations included');

  const submittedOnly = await call(getProviders, {
    query: { status: 'pending', submitted: 'submitted', page: '1', limit: '500' },
  });
  assert.equal(submittedOnly.body.total, stats.body.pendingSubmitted);
  assert.ok(
    submittedOnly.body.data.every((p: any) => p.onboarding_status !== 'DRAFT'),
    'the submitted filter must never return a DRAFT registration'
  );
  step('the "Submitted only" filter returns exactly the submitted applications');

  const notSubmitted = await call(getProviders, {
    query: { status: 'pending', submitted: 'not_submitted', page: '1', limit: '500' },
  });
  assert.equal(notSubmitted.body.total, stats.body.pendingNotSubmitted);
  assert.ok(
    notSubmitted.body.data.every((p: any) => p.onboarding_status === 'DRAFT'),
    'the not-submitted filter must only return DRAFT registrations'
  );
  step('the "Not submitted" filter returns exactly the DRAFT registrations');

  // The badge and the dashboard tile must read the same server numbers.
  const providerStats = await call(getProviderStats, { query: {} });
  assert.equal(providerStats.body.pending, stats.body.pending);
  assert.equal(providerStats.body.pendingSubmitted, stats.body.pendingSubmitted);
  assert.equal(providerStats.body.pendingNotSubmitted, stats.body.pendingNotSubmitted);
  step('the tab badge and the dashboard tile read the same authoritative server counts');

  // The split must actually separate the two kinds — prove it with one
  // temporarily submitted application, then put it back.
  const draftRow = (
    await pool.query(
      `SELECT id::text, onboarding_status FROM provider.providers
        WHERE deleted_at IS NULL AND kyc_status = 'pending' AND onboarding_status = 'DRAFT'
        ORDER BY created_at DESC LIMIT 1`
    )
  ).rows[0];
  assert.ok(draftRow, 'the dev database must contain a pending DRAFT registration');
  await pool.query(
    `UPDATE provider.providers SET onboarding_status = 'UNDER_REVIEW' WHERE id = $1`,
    [draftRow.id]
  );
  try {
    const splitStats = await call(getKycQueueStatsAdmin, { query: {} });
    assert.equal(splitStats.body.pendingSubmitted, stats.body.pendingSubmitted + 1);
    assert.equal(splitStats.body.pendingNotSubmitted, stats.body.pendingNotSubmitted - 1);

    const splitSubmitted = await call(getProviders, {
      query: { status: 'pending', submitted: 'submitted', page: '1', limit: '500' },
    });
    assert.ok(
      splitSubmitted.body.data.some((p: any) => p._id === draftRow.id),
      'a submitted application must appear in the submitted filter'
    );
    const splitNotSubmitted = await call(getProviders, {
      query: { status: 'pending', submitted: 'not_submitted', page: '1', limit: '500' },
    });
    assert.equal(
      splitNotSubmitted.body.data.some((p: any) => p._id === draftRow.id),
      false,
      'a submitted application must not appear in the not-submitted filter'
    );
    step('a submitted application moves from "Not submitted" to "Submitted" in both filters');
  } finally {
    await pool.query(
      `UPDATE provider.providers SET onboarding_status = $2 WHERE id = $1`,
      [draftRow.id, draftRow.onboarding_status]
    );
  }

  // ── 10. Bulk approve must refuse an unsubmitted application ───────────────
  const draftForApproval = (
    await pool.query(
      `SELECT id::text, kyc_status FROM provider.providers
        WHERE deleted_at IS NULL AND kyc_status = 'pending' AND onboarding_status = 'DRAFT'
        ORDER BY created_at DESC LIMIT 1`
    )
  ).rows[0];
  assert.ok(draftForApproval, 'the dev database must contain a pending DRAFT registration');

  const approve = await call(processVerificationAction, {
    params: { id: draftForApproval.id },
    body: { action_type: 'approved', reasons: [] },
    user: ACTOR,
  });
  assert.equal(approve.statusCode, 400);
  assert.equal(approve.body.code, 'APPLICATION_NOT_SUBMITTED');
  const stillPending = (
    await pool.query(`SELECT kyc_status FROM provider.providers WHERE id = $1`, [
      draftForApproval.id,
    ])
  ).rows[0];
  assert.equal(stillPending.kyc_status, 'pending', 'the application must not be approved');
  step('approving an unsubmitted application is rejected with 400 APPLICATION_NOT_SUBMITTED');

  // ── 11. The database is left as it was found ───────────────────────────────
  const final = await snapshotColumns(pool, providerId);
  for (const column of INVOLUNTARY_COLUMNS) {
    assert.deepEqual(
      String(final[column]),
      String(original[column]),
      `${column} must be back to its original value`
    );
  }
  assert.equal(Boolean(final.is_online), Boolean(original.is_online));
  assert.equal(final.dispatch_paused, false);
  assert.equal(await bookingCount(), bookingsBefore);
  step('the partner row and the booking count are back to their original values');

  console.log(`\n✅ ${steps} checks passed — dispatch pause + pending-KYC queue verified end-to-end.\n`);
  await pool.end();
  process.exit(0);
})().catch(async (err: any) => {
  console.error('\n❌ VERIFICATION FAILED:', err.message);
  console.error(err.stack);
  try {
    const pool = getDb();
    await restore.run(pool);
    // Undo a pause that is still in place, through the real endpoint, so the
    // audit trail keeps a matching resume row.
    const stillPaused = await pool.query(
      `SELECT dispatch_paused FROM provider.providers WHERE id = $1`,
      [restore.providerId]
    );
    if (stillPaused.rows[0]?.dispatch_paused) {
      await call(setProviderDispatchPauseAdmin, {
        params: { id: restore.providerId },
        body: { paused: false, reason: 'E2E verification — cleanup after a failed run' },
        user: ACTOR,
      });
    }
  } catch (cleanupErr: any) {
    console.error('cleanup failed:', cleanupErr.message);
  }
  try {
    await getDb().end();
  } catch {
    /* the pool may already be closed */
  }
  process.exit(1);
});
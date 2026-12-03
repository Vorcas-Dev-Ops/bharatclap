/**
 * g4a_snapshot_concurrency_test.ts — Gate 4A closure condition B.
 *
 * Real-PostgreSQL concurrency proof for snapshot version allocation under
 * competing scope-change amendments. Drives the ACTUAL repository functions
 * (bookingAmendmentRepository) from separate pg.Client sessions against the
 * rehearsal database, mirroring approveScopeChange()'s transaction order:
 *
 *   findByIdForUpdate -> getBooking -> applyScopeChange (booking CAS)
 *   -> writeFinancialSnapshot (MAX+1) -> refund obligation -> transitions
 *   -> events -> COMMIT
 *
 * Scenario S0 doubles as a structural finding: uq_scope_change_pending_per_
 * booking permits at most ONE pending scope_change per booking, so two
 * DIFFERENT amendments can never legally be applied concurrently — the race
 * surface is (a) the same amendment approved twice, (b) a scope change
 * racing a different amendment KIND's money write, and (c) a hypothetical
 * ungated snapshot writer. All three are exercised below.
 *
 * Run:  cd booking-service
 *       npx tsx scripts/g4a_snapshot_concurrency_test.ts
 * Fixture rows are COMMITTED and tagged 'G4A-CONC-' (financial snapshots are
 * immutable by design — the evidence rows ARE the audit trail).
 */
import { Client } from 'pg';

const CFG = {
  host: process.env.PGHOST || '127.0.0.1',
  port: Number(process.env.PGPORT || 5432),
  user: process.env.PGUSER || 'postgres',
  password: process.env.PGPASSWORD || 'postgres',
  database: process.env.PGDATABASE || 'bharatclap_migration_test',
};

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { BookingAmendmentRepository: Repo } = require('../src/repositories/bookingAmendmentRepository');

const log = (...a: any[]) => console.log(...a);
let failures = 0;
const check = (label: string, ok: boolean, detail = '') => {
  log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  [${detail}]` : ''}`);
  if (!ok) failures++;
};

const newClient = async () => {
  const c = new Client(CFG);
  await c.connect();
  return c;
};

const snapshotInput = (bookingId: string, payable: number, reason: string) => ({
  bookingId, reason,
  grossServiceValue: 600, serviceGstRatePct: 5, serviceGstAmount: 30,
  platformFee: 49, platformFeeBase: 41.53, platformFeeGst: 7.47,
  commissionPct: 15, commissionAmount: 90, commissionGstAmount: 0,
  tdsAmount: 0.6, tcsAmount: 0, providerNet: 509.4, customerPayable: payable,
  codDueAmount: 0, taxRegime: 'SECTION_9_5_ECO',
  commissionRuleVersion: 1, commissionRuleSource: 'G4A_CONC_TEST',
  platformFeeRuleVersion: 1, platformFeeSource: 'G4A_CONC_TEST',
  taxConfigVersion: 'G4A-CONC-V1', taxConfigSource: 'TEST_FIXTURE',
  calcInputs: { fixture: 'G4A-CONC' },
});

/** Mirrors the zero/negative-delta branch of approveScopeChange() exactly. */
async function approveSession(bookingId: string, amendmentId: string, userId: string, opts: {
  grossDelta: number; payableDelta: number; withRefund: boolean; preSleepMs?: number;
}) {
  const c = await newClient();
  const t0 = Date.now();
  try {
    await c.query('BEGIN');
    const locked = await Repo.findByIdForUpdate(amendmentId, c);
    if (!locked || locked.status !== 'quoted') {
      await c.query('ROLLBACK');
      return { result: 'CONFLICT_STATUS', ms: Date.now() - t0 };
    }
    const refreshed = await Repo.getBooking(bookingId, c);
    if (!refreshed) { await c.query('ROLLBACK'); return { result: 'NO_BOOKING', ms: Date.now() - t0 }; }
    if (opts.preSleepMs) await new Promise((r) => setTimeout(r, opts.preSleepMs));
    const applied = await Repo.applyScopeChange({
      bookingId, expectedVersion: refreshed.version,
      grossDelta: opts.grossDelta, payableDelta: opts.payableDelta,
    }, c);
    if (!applied) { await c.query('ROLLBACK'); return { result: 'VERSION_CONFLICT', ms: Date.now() - t0 }; }

    const snap = await Repo.writeFinancialSnapshot(
      snapshotInput(bookingId, Number(applied.payable_amount), 'Scope change applied'), c);

    if (opts.withRefund) {
      await Repo.createRefundObligation({
        amendmentId, bookingId, amount: opts.payableDelta,
        reason: 'scope_change_reduction', idempotencyKey: `${amendmentId}:SCOPE_REFUND`,
      }, c);
    }
    const t1 = await Repo.transition({
      id: amendmentId, expectedVersion: Number(locked.version), fromStatuses: ['quoted'],
      toStatus: 'customer_approved', markCustomerApproved: true,
      pricingSnapshotVersion: snap?.snapshotVersion ?? null,
    }, c);
    if (!t1) { await c.query('ROLLBACK'); return { result: 'CONFLICT_TRANSITION', ms: Date.now() - t0 }; }
    const t2 = await Repo.transition({
      id: amendmentId, expectedVersion: Number(t1.version), fromStatuses: ['customer_approved'],
      toStatus: 'applied', markApplied: true,
      pricingSnapshotVersion: snap?.snapshotVersion ?? null,
      refundIdempotencyKey: opts.withRefund ? `${amendmentId}:SCOPE_REFUND` : null,
    }, c);
    if (!t2) { await c.query('ROLLBACK'); return { result: 'CONFLICT_TRANSITION', ms: Date.now() - t0 }; }
    await Repo.appendEvent(amendmentId, 'customer_approved', 'customer', userId, { delta_amount: opts.payableDelta }, c);
    await Repo.appendEvent(amendmentId, 'applied', 'customer', userId, {
      delta_amount: opts.payableDelta, pricing_snapshot_version: snap?.snapshotVersion ?? null,
    }, c);
    await c.query('COMMIT');
    return { result: 'APPLIED', snapshotVersion: snap?.snapshotVersion ?? null, ms: Date.now() - t0 };
  } catch (e: any) {
    try { await c.query('ROLLBACK'); } catch { /* Connection lost mid-rollback */ }
    return { result: 'ERROR', error: e.message, ms: Date.now() - t0 };
  } finally { await c.end().catch(() => {}); }
}

/** One extend-style money writer (applyExtendDelta), racing the scope path. */
async function extendSession(bookingId: string, preSleepMs: number) {
  const c = await newClient();
  try {
    await c.query('BEGIN');
    const bk = await Repo.getBooking(bookingId, c);
    if (preSleepMs) await new Promise((r) => setTimeout(r, preSleepMs));
    const applied = await Repo.applyExtendDelta({
      bookingId, expectedVersion: bk.version, extraMinutes: 30, delta: 100,
    }, c);
    if (!applied) { await c.query('ROLLBACK'); return { result: 'EXTEND_VERSION_CONFLICT' }; }
    await c.query('COMMIT');
    return { result: 'EXTEND_APPLIED' };
  } catch (e: any) {
    await c.query('ROLLBACK').catch(() => {});
    return { result: 'ERROR', error: e.message };
  } finally { await c.end().catch(() => {}); }
}

async function main() {
  log(`== Gate 4A snapshot concurrency test — ${CFG.database} @ ${CFG.host}:${CFG.port} ==\n`);
  const admin = await newClient();

  // ── committed fixtures ────────────────────────────────────────────────────
  const refUser = (await admin.query(`SELECT id FROM auth.users ORDER BY created_at LIMIT 1`)).rows[0]?.id;
  const refSub = (await admin.query(`SELECT id FROM catalog.subservices ORDER BY created_at LIMIT 1`)).rows[0]?.id;
  if (!refUser || !refSub) throw new Error('no seed user/subservice available in rehearsal DB');
  const addrRes = await admin.query(
    `INSERT INTO auth.addresses (user_id, address_type, house_no_building, address_line_1,
       area_locality, city, district, state, country, pincode, latitude, longitude,
       formatted_address, is_verified, is_default)
     VALUES ($1, 'Home', 'G4A-CONC', 'concurrency fixture', 'evidence', 'Bengaluru',
       'Bengaluru', 'KA', 'IN', '560001', 12.97, 77.59, 'G4A concurrency fixture', false, false)
     RETURNING id`, [refUser]);
  const addrId = addrRes.rows[0].id;

  const makeBooking = async (tag: string, payable: number) => {
    const r = await admin.query(
      `INSERT INTO booking.bookings (booking_id, user_id, subservice_id, address_id,
         scheduled_at, booking_time, status, payment_status, finance_status,
         service_price, payable_amount, payment_method)
       VALUES ('G4A-CONC-' || $2 || '-' || gen_random_uuid()::text, $1, $3, $4,
         NOW(), '12:00', 'in_progress', 'completed', 'pending', $5, $5, 'prepaid')
       RETURNING id, version`, [refUser, tag, refSub, addrId, payable]);
    const bk = r.rows[0];
    await admin.query(
      `INSERT INTO booking.booking_financial_snapshots (booking_id, snapshot_version,
         base_price, customer_payable, reason)
       VALUES ($1, 1, $2, $2, 'G4A-CONC initial snapshot')`, [bk.id, payable]);
    return bk;
  };
  const makeAmendment = async (bookingId: string, delta: number, kind = 'scope_change') => {
    const r = await admin.query(
      `INSERT INTO booking.booking_amendments (booking_id, kind, status, delta_amount,
         proposed_snapshot, expires_at)
       VALUES ($1, $3, 'quoted', $2, '{"fixture":"G4A-CONC"}'::jsonb,
         NOW() + INTERVAL '1 hour')
       RETURNING id`, [bookingId, delta, kind]);
    return r.rows[0].id;
  };

  // ── S0: structural invariant — a SECOND pending scope_change is impossible ─
  log('-- S0: schema forbids two pending scope_change amendments on one booking --');
  const bk0 = await makeBooking('S0', 600);
  const am0a = await makeAmendment(bk0.id, 0);
  let s0Err: any = null;
  try { await makeAmendment(bk0.id, 0); } catch (e: any) { s0Err = e; }
  check('S0 second pending scope_change refused by unique index',
    !!s0Err && s0Err.code === '23505' && /uq_scope_change_pending_per_booking/.test(s0Err.constraint || ''), s0Err?.constraint);

  // ── S1: same amendment approved twice concurrently ───────────────────────
  log('\n-- S1: the SAME quoted amendment is approved by two sessions at once --');
  const [s1a, s1b] = await Promise.all([
    approveSession(bk0.id, am0a, refUser, { grossDelta: 0, payableDelta: 0, withRefund: false }),
    approveSession(bk0.id, am0a, refUser, { grossDelta: 0, payableDelta: 0, withRefund: false, preSleepMs: 60 }),
  ]);
  log(`   session A: ${JSON.stringify(s1a)}\n   session B: ${JSON.stringify(s1b)}`);
  const s1Applied = [s1a, s1b].filter((s) => s.result === 'APPLIED');
  const s1Lost = [s1a, s1b].filter((s) => s.result === 'CONFLICT_STATUS');
  check('S1 exactly one application committed', s1Applied.length === 1);
  check('S1 loser refused on amendment row lock (status no longer quoted)', s1Lost.length === 1);
  check('S1 winner wrote snapshot version 2', s1Applied[0]?.snapshotVersion === 2);
  const bk0State = (await admin.query(`SELECT version, payable_amount FROM booking.bookings WHERE id=$1`, [bk0.id])).rows[0];
  check('S1 booking version moved exactly once, money unchanged (delta 0)',
    Number(bk0State.version) === Number(bk0.version) + 1 && Number(bk0State.payable_amount) === 600);
  const snap0 = await admin.query(
    `SELECT snapshot_version, count(*) c FROM booking.booking_financial_snapshots
     WHERE booking_id=$1 GROUP BY 1 HAVING count(*) > 1`, [bk0.id]);
  check('S1 no duplicate snapshot versions', snap0.rows.length === 0);

  // ── S2: replay of the winner end to end (idempotent retry) ───────────────
  log('\n-- S2: full replay of the winner transaction (idempotency) --');
  const replay = await approveSession(bk0.id, am0a, refUser, { grossDelta: 0, payableDelta: 0, withRefund: false });
  log(`   replay: ${JSON.stringify(replay)}`);
  check('S2 replay refused (amendment already applied)', replay.result === 'CONFLICT_STATUS');
  const bk0After = (await admin.query(`SELECT version FROM booking.bookings WHERE id=$1`, [bk0.id])).rows[0];
  const snap0Count = (await admin.query(`SELECT count(*)::int c FROM booking.booking_financial_snapshots WHERE booking_id=$1`, [bk0.id])).rows[0].c;
  check('S2 booking version + snapshot count unchanged by replay',
    Number(bk0After.version) === Number(bk0State.version) && snap0Count === 2);

  // ── S3: scope apply racing an EXTEND money writer on the same booking ────
  log('\n-- S3: gated scope-change apply races applyExtendDelta (cross-kind CAS) --');
  const bk1 = await makeBooking('S3', 600);
  const am1 = await makeAmendment(bk1.id, 0);
  const [s3scope, s3extend] = await Promise.all([
    approveSession(bk1.id, am1, refUser, { grossDelta: 0, payableDelta: 0, withRefund: false }),
    extendSession(bk1.id, 60),
  ]);
  log(`   scope:  ${JSON.stringify(s3scope)}\n   extend: ${JSON.stringify(s3extend)}`);
  const s3ScopeWon = s3scope.result === 'APPLIED';
  const s3ExactlyOne = (s3ScopeWon ? 1 : 0) + (s3extend.result === 'EXTEND_APPLIED' ? 1 : 0) === 1;
  check('S3 exactly one of the two money writers committed', s3ExactlyOne);
  check('S3 loser saw the booking CAS change (VERSION_CONFLICT)',
    (s3ScopeWon && s3extend.result === 'EXTEND_VERSION_CONFLICT') ||
    (!s3ScopeWon && s3scope.result === 'VERSION_CONFLICT'));
  const bk1State = (await admin.query(`SELECT payable_amount, service_price, version FROM booking.bookings WHERE id=$1`, [bk1.id])).rows[0];
  if (s3ScopeWon) {
    check('S3 scope winner: payable 600 (zero delta), one snapshot v2', Number(bk1State.payable_amount) === 600);
    const s = await admin.query(`SELECT count(*)::int c, max(snapshot_version)::int m FROM booking.booking_financial_snapshots WHERE booking_id=$1`, [bk1.id]);
    check('S3 extend loser left NO snapshot', s.rows[0].c === 2 && s.rows[0].m === 2);
    const e = (await admin.query(`SELECT count(*)::int c FROM booking.booking_amendment_events WHERE amendment_id=$1`, [am1])).rows[0].c;
    check('S3 winner wrote exactly its 2 events', e === 2);
  } else {
    check('S3 extend winner moved money once (payable 700), scope rolled back snapshotless',
      Number(bk1State.payable_amount) === 700);
    const s = await admin.query(`SELECT count(*)::int c FROM booking.booking_financial_snapshots WHERE booking_id=$1`, [bk1.id]);
    check('S3 rolled-back scope write left no snapshot', s.rows[0].c === 1);
    const amState = (await admin.query(`SELECT status FROM booking.booking_amendments WHERE id=$1`, [am1])).rows[0].status;
    check('S3 scope amendment still quoted after losing the race', amState === 'quoted');
  }

  // ── S4: negative delta — obligation uniqueness + sequential second amendment ─
  log('\n-- S4: negative delta apply, obligation replay, then a SECOND amendment --');
  const bk2 = await makeBooking('S4', 600);
  const am2a = await makeAmendment(bk2.id, -200);
  const s4a = await approveSession(bk2.id, am2a, refUser, { grossDelta: -200, payableDelta: -200, withRefund: true });
  log(`   first apply: ${JSON.stringify(s4a)}`);
  const bk2State = (await admin.query(`SELECT payable_amount FROM booking.bookings WHERE id=$1`, [bk2.id])).rows[0];
  check('S4 reduction applied once (600 -> 400)', s4a.result === 'APPLIED' && Number(bk2State.payable_amount) === 400);
  const refunds2 = await admin.query(
    `SELECT amount, status FROM booking.booking_amendment_refunds WHERE booking_id=$1`, [bk2.id]);
  check('S4 exactly ONE pending refund obligation, positive amount',
    refunds2.rows.length === 1 && refunds2.rows[0].status === 'pending' && Number(refunds2.rows[0].amount) === 200);
  // obligation replay inside a fresh tx is a no-op
  const repClient = await newClient();
  try {
    await repClient.query('BEGIN');
    const rep = await Repo.createRefundObligation({
      amendmentId: am2a, bookingId: bk2.id, amount: -200,
      reason: 'scope_change_reduction', idempotencyKey: 'replay',
    }, repClient);
    await repClient.query('ROLLBACK');
    check('S4 obligation replay returns null (ON CONFLICT amendment_id)', rep === null);
  } finally { await repClient.end().catch(() => {}); }
  // the slot freed after 'applied' => a second amendment can be quoted + applied
  const am2b = await makeAmendment(bk2.id, -100);
  const s4b = await approveSession(bk2.id, am2b, refUser, { grossDelta: -100, payableDelta: -100, withRefund: true });
  log(`   second amendment: ${JSON.stringify(s4b)}`);
  check('S4 second sequential amendment applied as snapshot v3',
    s4b.result === 'APPLIED' && s4b.snapshotVersion === 3);
  const bk2Final = (await admin.query(`SELECT payable_amount, version FROM booking.bookings WHERE id=$1`, [bk2.id])).rows[0];
  check('S4 money moved exactly twice total (600 -> 300)', Number(bk2Final.payable_amount) === 300);
  const refundsFinal = await admin.query(
    `SELECT count(*)::int c, count(DISTINCT amendment_id)::int d FROM booking.booking_amendment_refunds WHERE booking_id=$1`, [bk2.id]);
  check('S4 one obligation per amendment (2 rows, 2 amendments)',
    refundsFinal.rows[0].c === 2 && refundsFinal.rows[0].d === 2);

  // ── S5: adversarial — ungated MAX+1 writer vs the unique index ───────────
  log('\n-- S5: adversarial probe — two UNGATED concurrent MAX+1 snapshot writes --');
  const bk3 = await makeBooking('S5', 600);
  const ungated = async (reason: string, holdMs: number) => {
    const c = await newClient();
    try {
      await c.query('BEGIN');
      const snap = await Repo.writeFinancialSnapshot(snapshotInput(bk3.id, 600, reason), c);
      await new Promise((r) => setTimeout(r, holdMs));
      await c.query('COMMIT');
      return { wrote: snap?.snapshotVersion ?? 'CONFLICT->null' };
    } catch (e: any) {
      await c.query('ROLLBACK').catch(() => {});
      return { error: e.code || e.message };
    } finally { await c.end().catch(() => {}); }
  };
  const [u1, u2] = await Promise.all([ungated('G4A-CONC UNGATED-A', 150), ungated('G4A-CONC UNGATED-B', 150)]);
  log(`   ungated A: ${JSON.stringify(u1)}\n   ungated B: ${JSON.stringify(u2)}`);
  const snap3 = await admin.query(
    `SELECT snapshot_version, count(*) c FROM booking.booking_financial_snapshots
     WHERE booking_id=$1 GROUP BY 1 HAVING count(*) > 1`, [bk3.id]);
  check('S5 duplicate (booking_id, snapshot_version) impossible even ungated', snap3.rows.length === 0);
  check('S5 exactly one ungated writer landed; the other was DROPPED SILENTLY (null)',
    [u1, u2].filter((u) => u.wrote === 'CONFLICT->null').length === 1 &&
    [u1, u2].filter((u) => typeof u.wrote === 'number').length === 1);
  log('   => proves the CAS gate is load-bearing: a null snapshotWrite after a won CAS');
  log('      must be a hard error, never a silent "applied without snapshot".');

  // ── global invariants ────────────────────────────────────────────────────
  log('\n-- global invariant scan --');
  const dupes = await admin.query(
    `SELECT booking_id, snapshot_version, count(*) FROM booking.booking_financial_snapshots
     GROUP BY 1,2 HAVING count(*) > 1`);
  check('no duplicate snapshot versions anywhere in the table', dupes.rows.length === 0);
  const gaps = await admin.query(
    `SELECT s.booking_id FROM (SELECT DISTINCT booking_id FROM booking.booking_financial_snapshots) s
     WHERE (SELECT max(snapshot_version) FROM booking.booking_financial_snapshots f WHERE f.booking_id = s.booking_id)
         <> (SELECT count(*) FROM booking.booking_financial_snapshots f WHERE f.booking_id = s.booking_id)`);
  check('snapshot version sequences are gap-free per booking', gaps.rows.length === 0, gaps.rows.map((r: any) => r.booking_id).join(','));
  const negRefs = (await admin.query(
    `SELECT count(*)::int c FROM booking.booking_amendment_refunds WHERE amount <= 0`)).rows[0].c;
  check('no non-positive refund obligations', negRefs === 0);

  await admin.end();
  log(`\n== ${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`} ==`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });

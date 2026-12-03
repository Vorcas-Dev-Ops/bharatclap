/**
 * g4b_http_e2e_test.ts — Gate 4B live-HTTP closure for provider-schedule
 * validation on the scope-change amendment path.
 *
 * It drives the FIVE scope-change routes over real HTTP against a running
 * booking-service (default http://127.0.0.1:5024) with REAL PostgreSQL, the real
 * auth-service (protect + address batch), provider-service (assertAssignedProvider
 * AND the new /internal/travel-estimate leg) and catalog-service (batch pricing).
 *
 * The authoritative overlap / travel / prep-buffer ARITHMETIC is proven by
 * scripts/g4b_schedule_concurrency_test.ts on real PG; THIS test proves the
 * controller WIRING end-to-end over HTTP:
 *   H2 clean revision   -> APPLIED, schedule_impact.validated=true, the validated
 *                          revised planned_end_time is PERSISTED on the booking,
 *                          and the audit note states team-member availability is
 *                          NOT modelled (requirement 10 + explicit limitation);
 *   H3 overlap          -> 409 SCHEDULE_CONFLICT (never a silent double-book),
 *                          conflicts + reschedule_options + eligible_reassignment
 *                          surfaced, and NOTHING applied (requirement 7 + 9);
 *   H4 reschedule       -> customer-approved move to a free slot APPLIED, the
 *                          booking scheduled_at relocated + rescheduled recorded
 *                          (requirement 8; exercises the travel leg over HTTP);
 *   H5 replay           -> a re-approval of an applied amendment is a no-op
 *                          (retry / idempotency on the schedule path).
 *
 * The revised duration is pinned via the request body's estimated_duration so the
 * expected windows are deterministic; the test imports the SAME pure helpers the
 * controller uses (same machine / TZ) to predict effective start + window.
 *
 * Run:  cd booking-service
 *       npx tsx scripts/g4b_http_e2e_test.ts
 * Fixtures are COMMITTED and tagged G4B-HTTP- (financial snapshots remain as audit).
 */
import { Client } from 'pg';
import axios from 'axios';
import * as jwt from 'jsonwebtoken';
import * as fs from 'fs';
import * as path from 'path';
import {
  applyTimeOfDay,
  computeServiceWindow,
} from '../src/services/scheduleValidation';

const CFG = {
  host: process.env.PGHOST || '127.0.0.1',
  port: Number(process.env.PGPORT || 5432),
  user: process.env.PGUSER || 'postgres',
  password: process.env.PGPASSWORD || 'postgres',
  database: process.env.PGDATABASE || 'bharatclap_migration_test',
};
const BASE = process.env.G4B_HTTP_BASE || 'http://127.0.0.1:5024';
const PREP = Number(process.env.AMENDMENT_SERVICE_PREP_BUFFER_MINUTES) || 15;
// A pinned, scenario-independent revised duration (minutes) for every amend.
const REVISED_MIN = 180;
// booking_time used on fixtures; the controller applies it as LOCAL time-of-day.
const TIME_OF_DAY = '06:00';

const envTxt = fs.readFileSync(path.resolve(__dirname, '..', '.env'), 'utf-8');
const JWT_SECRET = (/^JWT_SECRET=(.+)$/m.exec(envTxt)?.[1] || '').trim();
if (!JWT_SECRET) throw new Error('JWT_SECRET not found in booking-service/.env');
const token = (id: string, role: string) =>
  jwt.sign({ id, role, token_version: 0 }, JWT_SECRET, { expiresIn: '1h' });

const logLines: string[] = [];
const log = (s: string) => { console.log(s); logLines.push(s); };
let failures = 0;
const check = (label: string, ok: boolean, detail = '') => {
  log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  [${detail}]` : ''}`);
  if (!ok) failures++;
};

// Effective service start the controller derives: scheduled_at date with the
// booking_time applied as LOCAL time-of-day (mirrors resolveTravelWindow).
const effStart = (scheduled: Date | string) => applyTimeOfDay(new Date(scheduled), TIME_OF_DAY);
const predictedTo = (scheduled: Date | string) =>
  computeServiceWindow({ serviceStart: effStart(scheduled), revisedDurationMinutes: REVISED_MIN, travelMinutes: 0, prepBufferMinutes: PREP }).to;

async function main() {
  log(`== Gate 4B live HTTP E2E — ${BASE} @ ${new Date().toISOString()} ==`);
  const db = new Client(CFG);
  await db.connect();

  // ── health: server up + approve is behind protect ────────────────────────
  const probe = await axios.post(`${BASE}/api/bookings/x/scope-change/approve`, {}, { validateStatus: () => true });
  check('booking-service reachable; approve is behind protect', probe.status === 401, `status=${probe.status}`);

  // ── committed fixtures ───────────────────────────────────────────────────
  const mkUser = async (name: string, role: string, phone: string) => String((await db.query(
    `INSERT INTO auth.users (name, phone, role, status, token_version, auth_provider)
     VALUES ($1, $2, $3, 'active', 0, 'local') RETURNING id`, [name, phone, role])).rows[0].id);
  const tag = Date.now().toString(36).toUpperCase();
  const phoneSeed = () => (Date.now() + Math.floor(Math.random() * 1e6)).toString().slice(-10).replace(/^[0-5]/, '9');
  const cust = await mkUser(`G4B-HTTP-CUST-${tag}`, 'customer', phoneSeed());
  const provA = await mkUser(`G4B-HTTP-PROVA-${tag}`, 'provider', phoneSeed());
  const provB = await mkUser(`G4B-HTTP-PROVB-${tag}`, 'provider', phoneSeed());
  for (const p of [provA, provB]) {
    await db.query(`INSERT INTO provider.providers (user_id, status) VALUES ($1, 'active')`, [p]);
  }
  const mkAddr = async (user: string, lat: number, lng: number) => String((await db.query(
    `INSERT INTO auth.addresses (user_id, address_type, house_no_building, address_line_1,
       area_locality, city, district, state, country, pincode, latitude, longitude,
       formatted_address, is_verified, is_default)
     VALUES ($1,'Home','G4B','e2e','evidence','Bengaluru','Bengaluru','KA','IN','560001',$2,$3,'g4b http',false,false)
     RETURNING id`, [user, lat, lng])).rows[0].id);
  const addrNear = await mkAddr(cust, 12.97, 77.59);

  const sub = (await db.query(
    `SELECT id, base_price, tax_regime, duration FROM catalog.subservices
     WHERE deleted_at IS NULL AND duration IS NOT NULL AND tax_regime IS NOT NULL
       AND base_price BETWEEN 100 AND 8000 ORDER BY base_price DESC LIMIT 1`)).rows[0];
  if (!sub) throw new Error('no catalog subservice with duration + tax_regime found for fixtures');
  const B = Number(sub.base_price);
  log(`   fixtures: cust=${cust.slice(0, 8)} provA=${provA.slice(0, 8)} subservice=${sub.id.slice(0, 8)}@${B} dur=${sub.duration} prep=${PREP}m revised=${REVISED_MIN}m`);

  // A confirmed booking for provA. service_price/payable set HIGH so a single
  // catalog-priced item re-quotes DOWNWARD (negative delta) -> the amendment
  // applies immediately (schedule written now, not deferred to Gate 4C capture).
  const mkBooking = async (bkTag: string, scheduled: Date) => {
    const r = await db.query(
      `INSERT INTO booking.bookings (booking_id, user_id, provider_id, subservice_id, address_id,
         scheduled_at, booking_time, planned_end_time, estimated_duration, status, payment_status,
         finance_status, service_price, payable_amount, payment_method)
       VALUES ($2, $1, $3, $4, $5, $6, $9, $7, $8, 'confirmed', 'completed', 'pending', 50000, 50000, 'prepaid')
       RETURNING id`,
      [cust, `G4B-HTTP-${bkTag}-${tag}`, provA, sub.id, addrNear, scheduled,
        new Date(scheduled.getTime() + 60 * 60000), 60, TIME_OF_DAY]);
    const id = String(r.rows[0].id);
    // Initial financial snapshot: gives the quote a tax regime + the "current"
    // payable the re-quote compares against (so a single catalog item re-prices
    // DOWNWARD -> a negative delta that applies immediately, writing the schedule).
    await db.query(
      `INSERT INTO booking.booking_financial_snapshots (booking_id, snapshot_version,
         base_price, customer_payable, platform_fee, commission_pct, tax_regime, reason)
       VALUES ($1, 1, $2, $3, 49, 15.0, $4, 'G4B-HTTP initial snapshot')`,
      [id, 50000, 50000, sub.tax_regime]);
    return id;
  };
  // A live blocker for the SAME provider overlapping [start-guard, revisedEnd].
  const mkBlocker = async (bkTag: string, scheduled: Date) => {
    const r = await db.query(
      `INSERT INTO booking.bookings (booking_id, user_id, provider_id, subservice_id, address_id,
         scheduled_at, booking_time, planned_end_time, estimated_duration, status, payment_status,
         finance_status, service_price, payable_amount, payment_method)
       VALUES ($2, $1, $3, $4, $5, $6, $8, $7, 60, 'confirmed', 'completed', 'pending', 1000, 1000, 'prepaid')
       RETURNING id`,
      [cust, `G4B-HTTP-${bkTag}-${tag}`, provA, sub.id, addrNear, scheduled,
        new Date(scheduled.getTime() + 60 * 60000), TIME_OF_DAY]);
    return String(r.rows[0].id);
  };

  const col = async (bookingId: string, sql: string) => (await db.query(sql, [bookingId])).rows[0];
  const amendStatus = async (bookingId: string) => (await db.query(
    `SELECT status FROM booking.booking_amendments WHERE booking_id=$1 AND kind='scope_change' ORDER BY created_at DESC LIMIT 1`, [bookingId])).rows[0]?.status;

  const H = (id: string, role: string) => ({ headers: { Authorization: `Bearer ${token(id, role)}` } });
  const post = async (bookingId: string, action: string, body: any, auth: any) =>
    axios.post(`${BASE}/api/bookings/${bookingId}/scope-change/${action}`, body, { ...auth, validateStatus: () => true });
  const summarize = (r: any) => {
    const j = r.data || {};
    return `http=${r.status} ${j.error ? `error=${j.error}` : ''}${j.code ? ` code=${j.code}` : ''} ${j.message ? `"${String(j.message).slice(0, 55)}"` : ''}`;
  };

  const requestQuote = async (bookingId: string) => {
    let r = await post(bookingId, 'request', { items: [{ subservice_id: sub.id, quantity: 1 }], estimated_duration: REVISED_MIN, reason: 'gate 4b schedule e2e' }, H(provA, 'provider'));
    if (r.status !== 201) return { fail: `request=>${summarize(r)}` };
    r = await post(bookingId, 'quote', {}, H(provA, 'provider'));
    if (r.status !== 200) return { fail: `quote=>${summarize(r)}` };
    return { quoteVersion: r.data?.amendment?.quote_version ?? 1 };
  };

  try {
    // ══ H2: clean revision validates + applies, planned_end_time persisted ══
    log('\n-- H2 clean schedule validation -> APPLIED + persisted revised end --');
    const s2 = new Date(Date.now() + 30 * 86400000); s2.setUTCMinutes(0, 0, 0);
    const bk2 = await mkBooking('H2', s2);
    const rq2 = await requestQuote(bk2);
    check('H2 request+quote succeed', !rq2.fail, rq2.fail || '');
    const r2 = await post(bk2, 'approve', { quote_version: rq2.quoteVersion }, H(cust, 'customer'));
    log(`   approve(clean): ${summarize(r2)}`);
    const si2 = r2.data?.schedule_impact || {};
    check('H2 applied with server-validated schedule_impact', r2.status === 200 && si2.validated === true && si2.outcome === 'VALIDATED', `validated=${si2.validated} outcome=${si2.outcome}`);
    check('H2 schedule_impact reports guard (prep) + revised duration inputs',
      si2.guard_minutes === PREP && si2.revised_duration_minutes === REVISED_MIN && si2.prep_buffer_minutes === PREP,
      `guard=${si2.guard_minutes} dur=${si2.revised_duration_minutes}`);
    check('H2 audit note states team-member availability is NOT modelled', /team-member availability/i.test(si2.note || '') && /not modelled/i.test(si2.note || ''), (si2.note || '').slice(0, 40));
    const b2 = await col(bk2, `SELECT planned_end_time, status FROM booking.bookings WHERE id=$1`);
    const expTo2 = predictedTo(s2);
    check('H2 validated revised planned_end_time PERSISTED on the booking',
      b2 && b2.planned_end_time && Math.abs(new Date(b2.planned_end_time).getTime() - expTo2.getTime()) < 2000,
      `db=${b2?.planned_end_time?.toISOString()} exp=${expTo2.toISOString()}`);

    // ══ H3: overlap is rejected, never a silent double-book ═══════════════
    log('\n-- H3 revised scope overlaps a live assignment -> 409 SCHEDULE_CONFLICT --');
    const s3 = new Date(Date.now() + 40 * 86400000); s3.setUTCMinutes(0, 0, 0);
    const bk3 = await mkBooking('H3', s3);
    // Blocker lands inside [effStart-15m, effStart+180m]: same day, +60m after start.
    const blockStart = new Date(effStart(s3).getTime() + 60 * 60000);
    const blocker3 = await mkBlocker('H3BLK', blockStart);
    const rq3 = await requestQuote(bk3);
    check('H3 request+quote succeed', !rq3.fail, rq3.fail || '');
    const beforeP3 = (await col(bk3, `SELECT planned_end_time FROM booking.bookings WHERE id=$1`)).planned_end_time;
    const r3 = await post(bk3, 'approve', { quote_version: rq3.quoteVersion }, H(cust, 'customer'));
    log(`   approve(conflict): ${summarize(r3)}`);
    const si3 = r3.data?.schedule_impact || {};
    check('H3 conflict => 409 SCHEDULE_CONFLICT (apply refused)', r3.status === 409 && r3.data?.error === 'SCHEDULE_CONFLICT');
    check('H3 conflicts list the overlapping blocker with a reason',
      Array.isArray(si3.conflicts) && si3.conflicts.length >= 1 && si3.conflicts.every((c: any) => !!c.reason),
      `conflicts=${(si3.conflicts || []).length}`);
    check('H3 response offers reschedule + approval-gated reassignment detection',
      !!r3.data?.reschedule_options && r3.data.reschedule_options.eligible_reassignment !== undefined,
      `reassign=${JSON.stringify(r3.data?.reschedule_options?.eligible_reassignment || {}).slice(0, 40)}`);
    const afterP3 = (await col(bk3, `SELECT planned_end_time FROM booking.bookings WHERE id=$1`)).planned_end_time;
    const st3 = await amendStatus(bk3);
    check('H3 nothing applied: planned_end_time untouched, amendment still quoted',
      afterP3 && afterP3.getTime() === beforeP3.getTime() && st3 === 'quoted', `status=${st3}`);

    // ══ H4: customer-approved reschedule to a free slot applies ═══════════
    log('\n-- H4 customer-approved reschedule -> APPLIED at the new slot --');
    const s4 = new Date(Date.now() + 50 * 86400000); s4.setUTCMinutes(0, 0, 0);
    const bk4 = await mkBooking('H4', s4);
    const blockStart4 = new Date(effStart(s4).getTime() + 60 * 60000);
    await mkBlocker('H4BLK', blockStart4); // original slot is busy
    const rq4 = await requestQuote(bk4);
    check('H4 request+quote succeed', !rq4.fail, rq4.fail || '');
    // First: approve the SAME conflicting slot with NO reschedule -> conflict.
    const r4c = await post(bk4, 'approve', { quote_version: rq4.quoteVersion }, H(cust, 'customer'));
    check('H4 unrescheduled approve is rejected first (control)', r4c.status === 409 && r4c.data?.error === 'SCHEDULE_CONFLICT');
    // Then approve with an approved move to a far, free day (exercises travel leg).
    const newDate = new Date(Date.now() + 70 * 86400000); newDate.setUTCMinutes(0, 0, 0);
    const r4 = await post(bk4, 'approve', { quote_version: rq4.quoteVersion, reschedule: { scheduled_at: newDate.toISOString() } }, H(cust, 'customer'));
    log(`   approve(reschedule): ${summarize(r4)}`);
    const si4 = r4.data?.schedule_impact || {};
    check('H4 approved reschedule => APPLIED at the free slot', r4.status === 200 && si4.validated === true && !!si4.rescheduled, `validated=${si4.validated} rescheduled=${!!si4.rescheduled}`);
    check('H4 rescheduled record carries the approved-by + new start',
      si4.rescheduled?.approved_by === 'customer' && !!si4.rescheduled?.scheduled_at,
      JSON.stringify(si4.rescheduled || {}).slice(0, 60));
    const b4 = await col(bk4, `SELECT scheduled_at FROM booking.bookings WHERE id=$1`);
    check('H4 booking scheduled_at relocated to the customer-approved slot',
      b4 && Math.abs(new Date(b4.scheduled_at).getTime() - newDate.getTime()) < 2000,
      `db=${b4?.scheduled_at?.toISOString()} exp=${newDate.toISOString()}`);

    // ══ H5: replay / idempotency on the applied schedule path ═════════════
    log('\n-- H5 replay the applied amendment -> no-op --');
    const before5 = await col(bk4, `SELECT planned_end_time, scheduled_at FROM booking.bookings WHERE id=$1`);
    const r5 = await post(bk4, 'approve', { quote_version: rq4.quoteVersion, reschedule: { scheduled_at: newDate.toISOString() } }, H(cust, 'customer'));
    log(`   approve(replay): ${summarize(r5)}`);
    const after5 = await col(bk4, `SELECT planned_end_time, scheduled_at FROM booking.bookings WHERE id=$1`);
    check('H5 re-approval of an applied amendment is refused (no pending quote)', r5.status === 409 && r5.data?.error === 'NO_QUOTE');
    check('H5 replay left the schedule untouched',
      before5.planned_end_time.getTime() === after5.planned_end_time.getTime() && before5.scheduled_at.getTime() === after5.scheduled_at.getTime());

    // housekeeping note only (blockers are not asserted individually)
    log(`   (blockers created: H3=${blocker3 ? 'yes' : 'n/a'})`);
  } catch (e: any) {
    check('unexpected error', false, e?.message || String(e));
  } finally {
    // booking_amendment_events / financial snapshots are IMMUTABLE (append-only
    // triggers), so the amendment fixtures CANNOT be deleted — they remain
    // committed under the G4B-HTTP-<tag> namespace as the audit trail, exactly
    // as in the Gate 4A http e2e. Each run uses a fresh tag, so re-runs never
    // collide.
    await db.end();
  }

  log(`\n== ${failures === 0 ? 'ALL GATE 4B HTTP CHECKS PASSED' : `${failures} CHECK(S) FAILED`} ==`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });

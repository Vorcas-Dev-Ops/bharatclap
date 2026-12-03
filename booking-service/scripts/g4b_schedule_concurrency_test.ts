/**
 * g4b_schedule_concurrency_test.ts — Gate 4B concurrency + schedule-validation
 * proof against REAL PostgreSQL.
 *
 * It drives the ACTUAL primitives the approve-apply path relies on, from
 * separate pg.Client sessions, mirroring scopeChangeController.approveScope
 * Change()'s transaction order EXCEPT the amendment state machine (which
 * uq_scope_change_pending_per_booking already serialises per booking):
 *
 *   lockProviderAdvisory(client, providerId)
 *   -> findProviderScheduleConflicts(..., forUpdate: true)   [authoritative]
 *   -> applyScopeChange (booking CAS: estimated_duration + planned_end_time)
 *   -> COMMIT
 *
 * Scenarios cover every Gate 4B test point: existing-booking overlap, extended
 * duration colliding with the next booking, travel-time conflict, prep-buffer
 * conflict, two concurrent amendments for the SAME provider window (only one
 * may reserve it), stale validation (a dispatch that lands between an advisory
 * pre-check and the authoritative revalidation), retry/idempotency, and the
 * provider-calendar reuse for a reassignment decision.
 *
 * Run:  cd booking-service
 *       npx tsx scripts/g4b_schedule_concurrency_test.ts
 * Fixture rows are COMMITTED and tagged 'G4B-CONC-'.
 */
import { Client } from 'pg';
import {
  computeServiceWindow,
  resolveServiceStart,
  revisedDurationFromSnapshot,
} from '../src/services/scheduleValidation';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { BookingAmendmentRepository: Repo } = require('../src/repositories/bookingAmendmentRepository');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { lockProviderAdvisory } = require('../src/utils/providerLock');

const CFG = {
  host: process.env.PGHOST || '127.0.0.1',
  port: Number(process.env.PGPORT || 5432),
  user: process.env.PGUSER || 'postgres',
  password: process.env.PGPASSWORD || 'postgres',
  database: process.env.PGDATABASE || 'bharatclap_migration_test',
};
const PREP = Number(process.env.AMENDMENT_SERVICE_PREP_BUFFER_MINUTES) || 15;

const log = (...a: any[]) => console.log(...a);
let failures = 0;
const check = (label: string, ok: boolean, detail = '') => {
  log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  [${detail}]` : ''}`);
  if (!ok) failures++;
};

const newClient = async () => { const c = new Client(CFG); await c.connect(); return c; };
const day = (offsetDays: number, hourUTC = 6) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offsetDays);
  d.setUTCHours(hourUTC, 0, 0, 0);
  return d;
};

async function main() {
  log(`== Gate 4B schedule/concurrency proof — real PG @ ${new Date().toISOString()} ==`);
  const admin = await newClient();

  // ── committed fixtures ────────────────────────────────────────────────────
  const tag = Date.now().toString(36).toUpperCase();
  const mkUser = async (role: string) =>
    String((await admin.query(
      `INSERT INTO auth.users (name, phone, role, status, token_version, auth_provider)
       VALUES ($1, $2, $3, 'active', 0, 'local') RETURNING id`,
      [`G4B-CONC-${role}-${tag}`, (Date.now() + Math.floor(Math.random() * 1e6)).toString().slice(-10).replace(/^[0]/, '9'), role],
    )).rows[0].id);
  const cust = await mkUser('customer');
  const provRow = await admin.query(
    `INSERT INTO provider.providers (user_id, status, availability_status, is_online)
     VALUES ($1, 'active', 'available', true) RETURNING id`, [await mkUser('provider')]);
  const providerId = String(provRow.rows[0].id);

  // A far address + a near address so TravelTimeService/Haversine yields a real
  // multi-minute travel leg between the two job locations.
  const mkAddr = async (lat: number, lng: number) => String((await admin.query(
    `INSERT INTO auth.addresses (user_id, address_type, house_no_building, address_line_1,
       area_locality, city, district, state, country, pincode, latitude, longitude,
       formatted_address, is_verified, is_default)
     VALUES ($1,'Home','G4B','e2e','evidence','Bengaluru','Bengaluru','KA','IN','560001',$2,$3,'g4b',false,false)
     RETURNING id`, [cust, lat, lng])).rows[0].id);
  const addrFar = await mkAddr(13.20, 77.80);   // ~35 km NE
  const addrNear = await mkAddr(12.97, 77.59);  // city centre

  const sub = (await admin.query(
    `SELECT id, tax_regime FROM catalog.subservices WHERE deleted_at IS NULL AND duration IS NOT NULL ORDER BY duration DESC LIMIT 1`)).rows[0];
  const subserviceId = String(sub.id);

  // INSERT a booking with an explicit service window [start, end] and status.
  const mkBooking = async (bkTag: string, start: Date, end: Date, status: string, addressId: string = addrNear) =>
    String((await admin.query(
      `INSERT INTO booking.bookings (booking_id, user_id, provider_id, subservice_id, address_id,
         scheduled_at, booking_time, planned_end_time, estimated_duration, status,
         payment_status, finance_status, service_price, payable_amount, payment_method)
       VALUES ($2, $1, $3, $4, $5, $6, '12:00', $7, $8, $9, 'completed', 'pending', 1000, 1000, 'prepaid')
       RETURNING id`,
      [cust, `G4B-CONC-${bkTag}-${tag}`, providerId, subserviceId, addressId, start, end,
        Math.round((end.getTime() - start.getTime()) / 60000), status],
    )).rows[0].id);

  const cleanup = async () => {
    await admin.query(`DELETE FROM booking.booking_amendment_payments WHERE booking_id IN (SELECT id FROM booking.bookings WHERE booking_id LIKE $1)`, [`G4B-CONC-%-${tag}`]);
    await admin.query(`DELETE FROM booking.booking_amendment_refunds WHERE booking_id IN (SELECT id FROM booking.bookings WHERE booking_id LIKE $1)`, [`G4B-CONC-%-${tag}`]);
    await admin.query(`DELETE FROM booking.booking_financial_snapshots WHERE booking_id IN (SELECT id FROM booking.bookings WHERE booking_id LIKE $1)`, [`G4B-CONC-%-${tag}`]);
    await admin.query(`DELETE FROM booking.booking_amendment_events WHERE amendment_id IN (SELECT id FROM booking.booking_amendments WHERE booking_id IN (SELECT id FROM booking.bookings WHERE booking_id LIKE $1))`, [`G4B-CONC-%-${tag}`]);
    await admin.query(`DELETE FROM booking.booking_amendments WHERE booking_id IN (SELECT id FROM booking.bookings WHERE booking_id LIKE $1)`, [`G4B-CONC-%-${tag}`]);
    await admin.query(`DELETE FROM booking.bookings WHERE booking_id LIKE $1`, [`G4B-CONC-%-${tag}`]);
    await admin.query(`DELETE FROM provider.providers WHERE id = $1`, [providerId]);
    await admin.query(`DELETE FROM auth.addresses WHERE user_id = $1`, [cust]);
    await admin.query(`DELETE FROM auth.users WHERE id IN ($1, $2)`, [cust, providerId]);
  };

  // Replicates the AUTHORITATIVE in-transaction schedule decision the controller
  // makes under the provider advisory lock: is the guard-widened window free?
  const authoritativeWindowFree = async (client: any, win: { from: Date; to: Date }, excludeId: string) => {
    await lockProviderAdvisory(client, providerId);
    const conflicts = await Repo.findProviderScheduleConflicts({
      providerId, from: win.from, to: win.to, excludeBookingId: excludeId, forUpdate: true,
    }, client);
    return conflicts.length === 0 ? { free: true, conflicts } : { free: false, conflicts };
  };

  try {
    // ── T1: existing-booking overlap -------------------------------------
    log('\n-- T1 existing-booking overlap --');
    const t1Start = day(2, 6); // 12:00 IST-ish baseline; day+2 06:00Z
    const base1 = await mkBooking('T1BASE', t1Start, new Date(t1Start.getTime() + 60 * 60000), 'confirmed');
    const target1 = await mkBooking('T1TARGET', day(2, 10), day(2, 11), 'confirmed'); // a same-day 2nd job
    // Revised: extend target into the base job's slot -> overlap.
    const win1 = computeServiceWindow({ serviceStart: resolveServiceStart({ scheduledAt: day(2, 6) })!, revisedDurationMinutes: 180, travelMinutes: 0, prepBufferMinutes: 0 });
    const c1 = await newClient();
    await c1.query('BEGIN');
    const r1 = await authoritativeWindowFree(c1, win1, target1);
    await c1.query('ROLLBACK'); await c1.end();
    check('T1 extended duration overlapping an existing confirmed booking is a conflict',
      !r1.free && r1.conflicts.some((x: any) => String(x.id) === base1), `conflicts=${r1.conflicts.length}`);

    // ── T2: extended duration conflicts with the NEXT booking -------------
    log('\n-- T2 extended duration collides with the next booking --');
    const next2 = await mkBooking('T2NEXT', day(3, 12), day(3, 13), 'confirmed');
    const cur2 = await mkBooking('T2CUR', day(3, 10), day(3, 11), 'confirmed');
    const win2 = computeServiceWindow({ serviceStart: day(3, 10), revisedDurationMinutes: 180, travelMinutes: 0, prepBufferMinutes: 0 }); // ends 13:00 -> into next2
    const c2 = await newClient(); await c2.query('BEGIN');
    const r2 = await authoritativeWindowFree(c2, win2, cur2);
    await c2.query('ROLLBACK'); await c2.end();
    check('T2 revision that runs into the following confirmed booking is rejected',
      !r2.free && r2.conflicts.some((x: any) => String(x.id) === next2), `conflicts=${r2.conflicts.map((x: any) => String(x.id).slice(0, 6)).join(',')}`);

    // ── T3: travel-time conflict -----------------------------------------
    log('\n-- T3 travel-time conflict --');
    // Previous job ends 11:00; next revised start 11:20; travel 30 -> window
    // from 10:50 catches the previous job's tail even though the service blocks
    // themselves do not overlap.
    const prev3 = await mkBooking('T3PREV', day(4, 9), day(4, 11), 'confirmed', addrFar);
    const cur3 = await mkBooking('T3CUR', day(4, 13), day(4, 14), 'confirmed', addrNear); // revised start 11:20
    const svc3 = resolveServiceStart({ scheduledAt: day(4, 11) })!; svc3.setUTCHours(11, 20, 0, 0);
    const win3 = computeServiceWindow({ serviceStart: svc3, revisedDurationMinutes: 60, travelMinutes: 30, prepBufferMinutes: 0 });
    const c3 = await newClient(); await c3.query('BEGIN');
    const r3 = await authoritativeWindowFree(c3, win3, cur3);
    await c3.query('ROLLBACK'); await c3.end();
    check('T3 travel-time leg into the next revised window is a conflict',
      !r3.free && r3.conflicts.some((x: any) => String(x.id) === prev3), `from=${win3.from.toISOString()} conflicts=${r3.conflicts.length}`);

    // ── T4: preparation-buffer conflict ----------------------------------
    log('\n-- T4 prep-buffer conflict --');
    const prev4 = await mkBooking('T4PREV', day(5, 9), day(5, 11), 'confirmed', addrNear);
    const cur4 = await mkBooking('T4CUR', day(5, 13), day(5, 14), 'confirmed', addrNear);
    const svc4 = new Date(day(5, 11)); svc4.setUTCHours(11, 10, 0, 0); // only 10 min after prev ends
    const win4 = computeServiceWindow({ serviceStart: svc4, revisedDurationMinutes: 60, travelMinutes: 0, prepBufferMinutes: PREP }); // PREP=15 -> from 10:55
    const c4 = await newClient(); await c4.query('BEGIN');
    const r4 = await authoritativeWindowFree(c4, win4, cur4);
    await c4.query('ROLLBACK'); await c4.end();
    check('T4 the configurable prep buffer reserves provider time and rejects a too-soon start',
      !r4.free && r4.conflicts.some((x: any) => String(x.id) === prev4), `guard=${win4.guardMinutes}m from=${win4.from.toISOString()}`);

    // ── T5: two CONCURRENT amendments cannot reserve the same window ------
    log('\n-- T5 concurrent amendments for the same provider window --');
    const cur5 = await mkBooking('T5CUR', day(6, 10), day(6, 11), 'confirmed', addrNear);
    // Two DIFFERENT bookings of the same provider both try to reserve [12:00,13:00].
    const a5 = await mkBooking('T5A', day(6, 8), day(6, 9), 'confirmed', addrNear);
    const b5 = await mkBooking('T5B', day(6, 7), day(6, 8), 'confirmed', addrNear);
    const claim5 = computeServiceWindow({ serviceStart: day(6, 12), revisedDurationMinutes: 60, travelMinutes: 0, prepBufferMinutes: 0 });
    const runClaim = async (which: string, excludeId: string) => {
      const c = await newClient();
      await c.query('BEGIN');
      const res = await authoritativeWindowFree(c, claim5, excludeId);
      if (res.free) {
        // Reserve the window by writing a confirmed job for the provider there.
        await c.query(
          `INSERT INTO booking.bookings (booking_id, user_id, provider_id, subservice_id, address_id,
             scheduled_at, booking_time, planned_end_time, estimated_duration, status, payment_status, finance_status,
             service_price, payable_amount, payment_method)
           VALUES ($2, $1, $3, $4, $5, $6, '12:00', $7, 60, 'confirmed', 'completed','pending',1000,1000,'prepaid')`,
          [cust, `G4B-CONC-RES-${which}-${tag}`, providerId, subserviceId, addrNear, claim5.from, claim5.to],
        );
      }
      await c.query('COMMIT');
      const out = { which, free: res.free };
      await c.end();
      return out;
    };
    // Fire both concurrently; the advisory lock serialises them.
    const [ra, rb] = await Promise.all([runClaim('A', a5), runClaim('B', b5)]);
    const reserved = (await admin.query(
      `SELECT count(*)::int c FROM booking.bookings WHERE provider_id=$1 AND booking_id LIKE $2`, [providerId, `G4B-CONC-RES-%-${tag}`])).rows[0].c;
    check('T5 two concurrent schedule reservations for the same provider window: at most one lands',
      reserved <= 1 && !(ra.free && rb.free && reserved > 1), `A.free=${ra.free} B.free=${rb.free} reservedRows=${reserved}`);

    // ── T6: stale validation (dispatch lands between pre-check and apply) --
    log('\n-- T6 stale advisory check vs authoritative revalidation --');
    const cur6 = await mkBooking('T6CUR', day(7, 10), day(7, 11), 'confirmed', addrNear);
    const win6 = computeServiceWindow({ serviceStart: day(7, 12), revisedDurationMinutes: 60, travelMinutes: 0, prepBufferMinutes: 0 });
    // Advisory pre-check (no lock): window is free.
    const advisory6 = await Repo.findProviderScheduleConflicts({ providerId, from: win6.from, to: win6.to, excludeBookingId: cur6 });
    check('T6 advisory pre-check sees the window free', advisory6.length === 0);
    // A concurrent dispatch commits a job into the window BEFORE our apply txn.
    await admin.query(
      `INSERT INTO booking.bookings (booking_id, user_id, provider_id, subservice_id, address_id,
         scheduled_at, booking_time, planned_end_time, estimated_duration, status, payment_status, finance_status,
         service_price, payable_amount, payment_method)
       VALUES ($2, $1, $3, $4, $5, $6, '12:00', $7, 60, 'confirmed', 'completed','pending',1000,1000,'prepaid')`,
      [cust, `G4B-CONC-D6-${tag}`, providerId, subserviceId, addrNear, day(7, 12), day(7, 13)]);
    // Authoritative revalidation under the lock must now see the conflict.
    const c6 = await newClient(); await c6.query('BEGIN');
    const r6 = await authoritativeWindowFree(c6, win6, cur6);
    await c6.query('ROLLBACK'); await c6.end();
    check('T6 authoritative revalidation catches the stale advisory result and rejects',
      !r6.free, `conflicts=${r6.conflicts.length}`);

    // ── T7: retry / idempotency of the apply CAS -------------------------
    log('\n-- T7 apply CAS retry idempotency --');
    const cur7 = await mkBooking('T7CUR', day(8, 10), day(8, 11), 'confirmed', addrNear);
    const v7 = (await admin.query(`SELECT version FROM booking.bookings WHERE id=$1`, [cur7])).rows[0].version;
    const end7 = new Date(day(8, 10).getTime() + 90 * 60000);
    const c7 = await newClient(); await c7.query('BEGIN');
    const first = await Repo.applyScopeChange({ bookingId: cur7, expectedVersion: v7, estimatedDuration: 90, grossDelta: 0, payableDelta: 0, plannedEndTime: end7 }, c7);
    await c7.query('COMMIT'); await c7.end();
    const c7b = await newClient(); await c7b.query('BEGIN');
    const replay = await Repo.applyScopeChange({ bookingId: cur7, expectedVersion: v7, estimatedDuration: 90, grossDelta: 0, payableDelta: 0, plannedEndTime: end7 }, c7b);
    await c7b.query('ROLLBACK'); await c7b.end();
    check('T7 apply CAS: first write wins, replay with the stale version is a no-op',
      !!first && replay === null, `first=${!!first} replay=${replay === null ? 'null' : 'row'}`);

    // ── T8: revised planned_end_time is persisted ------------------------
    log('\n-- T8 revised planned_end_time persisted by apply --');
    const persisted7 = (await admin.query(`SELECT planned_end_time, estimated_duration FROM booking.bookings WHERE id=$1`, [cur7])).rows[0];
    check('T8 apply wrote the validated planned_end_time + revised duration',
      new Date(persisted7.planned_end_time).getTime() === end7.getTime() && Number(persisted7.estimated_duration) === 90,
      `end=${persisted7.planned_end_time.toISOString()} dur=${persisted7.estimated_duration}`);

    // ── T9: reassignment reuses the same calendar conflict decision ------
    log('\n-- T9 provider reassignment eligibility reuses the calendar --');
    // A provider already booked across [12:00,13:00] must be judged busy for a
    // new claim in that window by the SAME primitive assign-eligibility uses.
    const win9 = computeServiceWindow({ serviceStart: day(6, 12), revisedDurationMinutes: 60, travelMinutes: 0, prepBufferMinutes: 0 });
    const c9 = await newClient(); await c9.query('BEGIN');
    const r9 = await authoritativeWindowFree(c9, win9, cur7); // exclude an unrelated id
    await c9.query('ROLLBACK'); await c9.end();
    check('T9 reassignment decision sees the provider busy for the target window',
      !r9.free, `conflicts=${r9.conflicts.length}`);

    // ── pure duration / end-time helpers --------------------------------
    log('\n-- P1 pure schedule helpers --');
    check('P1 revisedDurationFromSnapshot reads the approved revised duration', revisedDurationFromSnapshot({ estimated_duration: '90' }) === 90);
    check('P1 revisedDurationFromSnapshot rejects non-positive', revisedDurationFromSnapshot({ estimated_duration: 0 }) === null);
    const wP = computeServiceWindow({ serviceStart: new Date('2030-01-01T06:00:00Z'), revisedDurationMinutes: 90, travelMinutes: 20, prepBufferMinutes: 15 });
    check('P1 revised end = start + duration', wP.to.toISOString() === new Date('2030-01-01T07:30:00Z').toISOString(), wP.to.toISOString());
    check('P1 window start = start - (travel + prep) guard', wP.from.toISOString() === new Date('2030-01-01T05:25:00Z').toISOString() && wP.guardMinutes === 35, `from=${wP.from.toISOString()} guard=${wP.guardMinutes}`);
  } catch (e: any) {
    check('unexpected error', false, e?.message || String(e));
  } finally {
    await cleanup();
    await admin.end();
  }

  log(`\n== ${failures === 0 ? 'ALL GATE 4B CONCURRENCY CHECKS PASSED' : `${failures} CHECK(S) FAILED`} ==`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });

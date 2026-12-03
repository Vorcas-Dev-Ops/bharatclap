/**
 * masking_live_rehearsal.ts — does number masking actually work end to end?
 *
 * The jest suite (tests/masking.test.ts) mocks the repository and the provider,
 * so it can prove the arithmetic but not that a real booking assignment opens a
 * real session row, that a real click-to-call reaches the vendor, or that the
 * dial-in route is reachable. This rehearsal drives the RUNNING stack over HTTP
 * (gateway :5000 by default) against real PostgreSQL and the mock telephony
 * driver, and reports what the system really does today.
 *
 * It mutates one test fixture booking (reassigns its partner, tags the reason
 * with MASKING-REHEARSAL) and leaves a virtual number in the pool.
 *
 * Run:  cd booking-service
 *       npx tsx scripts/masking_live_rehearsal.ts
 *       GATEWAY=http://127.0.0.1:5004 npx tsx scripts/masking_live_rehearsal.ts
 */
import { Client } from 'pg';
import axios, { AxiosRequestConfig } from 'axios';
import * as jwt from 'jsonwebtoken';
import * as fs from 'fs';
import * as path from 'path';

const CFG = {
  host: process.env.PGHOST || '127.0.0.1',
  port: Number(process.env.PGPORT || 5432),
  user: process.env.PGUSER || 'postgres',
  password: process.env.PGPASSWORD || 'postgres',
  database: process.env.PGDATABASE || 'bharatclap_migration_test',
};
const BASE = process.env.GATEWAY || 'http://127.0.0.1:5000';
const REHEARSAL_NUMBER = '+918000000001';

const envTxt = fs.readFileSync(path.resolve(__dirname, '..', '.env'), 'utf-8');
const JWT_SECRET = (/^JWT_SECRET=(.+)$/m.exec(envTxt)?.[1] || '').trim();
if (!JWT_SECRET) throw new Error('JWT_SECRET not found in booking-service/.env');

const lines: string[] = [];
let failures = 0;
const log = (s: string) => { console.log(s); lines.push(s); };
const check = (label: string, ok: boolean, detail = '') => {
  log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  [${detail}]` : ''}`);
  if (!ok) failures++;
};
const info = (label: string, detail: string) => log(`NOTE  ${label}  ${detail}`);

const tokenFor = (id: string, role: string, version: number, extra: Record<string, any> = {}) =>
  jwt.sign({ id, role, token_version: version, ...extra }, JWT_SECRET, { expiresIn: '1h' });

const as = (token: string): AxiosRequestConfig => ({
  headers: { Authorization: `Bearer ${token}` },
  validateStatus: () => true,
});
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function main() {
  log(`== Number-masking live rehearsal — ${BASE} @ ${new Date().toISOString()} ==`);
  const db = new Client(CFG);
  await db.connect();

  // ── fixtures ──────────────────────────────────────────────────────────────
  const fix = await db.query(
    `SELECT b.id, b.booking_id, b.status, b.user_id, b.provider_id,
            cu.phone AS customer_phone, pu.phone AS provider_phone,
            a.token_version AS admin_version
       FROM booking.bookings b
       JOIN auth.users cu ON cu.id = b.user_id
       JOIN auth.users pu ON pu.id = b.provider_id
       CROSS JOIN (SELECT token_version FROM auth.admins
                    WHERE LOWER(email) = 'admin@bharatclap.com' AND status = 'active' LIMIT 1) a
      WHERE b.deleted_at IS NULL AND cu.phone IS NOT NULL AND pu.phone IS NOT NULL
        AND b.status IN ('assigned','provider_accepted','accepted','confirmed','ready_confirmed','on_the_way')
      ORDER BY b.created_at DESC LIMIT 1`
  );
  if (!fix.rows[0]) {
    log('FAIL  no assignable fixture booking with both phones present');
    await db.end();
    process.exitCode = 1;
    return;
  }
  const booking = fix.rows[0];
  const adminRow = await db.query(
    `SELECT id FROM auth.admins WHERE LOWER(email) = 'admin@bharatclap.com' AND status = 'active' LIMIT 1`
  );
  const adminToken = tokenFor(String(adminRow.rows[0].id), 'admin', Number(booking.admin_version ?? 0), { subject_type: 'admin' });
  const customerToken = tokenFor(String(booking.user_id), 'customer', 0);

  log(`booking ${booking.booking_id} status=${booking.status}`);
  log(`customer ${booking.customer_phone}  provider ${booking.provider_phone}`);

  // ── preflight: a restarting booking-service answers 503 through the gateway
  //    for every check, which would read as ten unrelated failures ──────────
  let probe: any = null;
  for (let i = 0; i < 12; i++) {
    probe = await axios.get(`${BASE}/api/masking/bookings/${booking.id}/masking`, as(customerToken));
    if (probe.status < 500) break;
    await sleep(1500);
  }
  if (probe.status >= 500) {
    check('preflight booking-service reachable through the gateway', false,
      `${probe.status} ${JSON.stringify(probe.data).slice(0, 160)}`);
    await db.end();
    process.exitCode = 1;
    return;
  }
  log(`preflight: gateway -> booking-service reachable (${probe.status})\n`);

  // ── 1. the app endpoint before any session exists ─────────────────────────
  const before = probe;
  check('[1] GET masking before a session exists is a clean 200',
    before.status === 200 && before.data?.available === false,
    `${before.status} ${JSON.stringify(before.data).slice(0, 120)}`);

  // ── 2. does the booking payload leak the other party's real number? ───────
  const viaBooking = await axios.get(`${BASE}/api/bookings/${booking.id}`, as(customerToken));
  const body = JSON.stringify(viaBooking.data || {});
  let digits = (booking.provider_phone || '').replace(/\D/g, '');
  const leaksRealProviderNumber = digits.length >= 10 && body.includes(digits);
  check("[2] booking payload must not carry the partner's real number",
    viaBooking.status === 200 && !leaksRealProviderNumber,
    viaBooking.status !== 200
      ? `GET /api/bookings/:id answered ${viaBooking.status}, nothing was proven`
      : leaksRealProviderNumber ? `provider ${booking.provider_phone} present in the payload` : 'not present');

  // ── 3. open a session through the real lifecycle path (admin reassign) ────
  // Dial-in routing needs an allocated number, and allocation only happens at
  // openSession time, so the pool has to be seeded BEFORE the session opens.
  await db.query(
    `INSERT INTO masking.virtual_numbers (number, telephony_vendor, vendor_ref)
     VALUES ($1, 'mock', 'rehearsal')
     ON CONFLICT (number) DO UPDATE SET status = 'active', released_at = NULL`,
    [REHEARSAL_NUMBER]
  );
  const candidates = await axios.get(`${BASE}/api/bookings/${booking.id}/assign-candidates`, as(adminToken));
  const candidateList: any[] = candidates.data?.candidates || candidates.data?.providers || [];
  info('[3] assign-candidates:', `${candidates.status} ${candidateList.length} eligible partner(s)`);

  // Candidates can legitimately be empty (area/service/time). Any OTHER active,
  // non-blocked partner can still be forced in with an override, which is what
  // support does in practice - and the masking hook must fire either way.
  const fallback = await db.query(
    `SELECT p.id, p.user_id, p.kyc_status, p.onboarding_status FROM provider.providers p
       JOIN auth.users u ON u.id = p.user_id
      WHERE p.status = 'active' AND u.deleted_at IS NULL AND u.status = 'active'
        AND p.user_id <> $1 AND p.user_id <> $2 AND u.phone IS NOT NULL
      ORDER BY (p.kyc_status = 'verified' AND p.onboarding_status = 'APPROVED') DESC, u.created_at
      LIMIT 1`,
    [booking.provider_id, booking.user_id]
  );
  const pick = candidateList[0] || fallback.rows[0] || null;
  const forceOverride = candidateList.length === 0;

  // The hard assignment gate only accepts a verified+APPROVED partner, and a
  // dev database can legitimately have none (every seeded row sits at
  // kyc=pending/DRAFT). Approve the fixture partner for the duration of this
  // run and put its state back at the end.
  const fixtureProvider = fallback.rows[0] || null;
  let restored = false;
  async function restoreFixtureProvider() {
    if (!fixtureProvider || restored) return;
    await db.query(
      `UPDATE provider.providers SET kyc_status = $2, onboarding_status = $3 WHERE id = $1`,
      [fixtureProvider.id, fixtureProvider.kyc_status, fixtureProvider.onboarding_status]
    );
    restored = true;
    info('fixture:', `partner ${fixtureProvider.user_id} kyc/onboarding restored to ${fixtureProvider.kyc_status}/${fixtureProvider.onboarding_status}`);
  }

  if (candidateList.length === 0 && fixtureProvider &&
      !(fixtureProvider.kyc_status === 'verified' && fixtureProvider.onboarding_status === 'APPROVED')) {
    await db.query(
      `UPDATE provider.providers SET kyc_status = 'verified', onboarding_status = 'APPROVED' WHERE id = $1`,
      [fixtureProvider.id]
    );
    info('fixture:', `partner ${fixtureProvider.user_id} approved for this run only`);
  }

  let providerIdAfter = String(booking.provider_id);
  let session: any = null;

  if (!pick) {
    check('[3] an eligible partner exists to assign', false, `assign-candidates -> ${candidates.status} ${JSON.stringify(candidates.data).slice(0, 200)}`);
  } else {
    const providerId = String((pick as any).userId || (pick as any).user_id || (pick as any).id);
    const reassigned = await axios.post(
      `${BASE}/api/bookings/${booking.id}/admin-reassign`,
      { providerId, reason: 'MASKING-REHEARSAL open session', ...(forceOverride ? { override: true } : {}) },
      { ...as(adminToken), headers: { ...as(adminToken).headers, 'Content-Type': 'application/json' } }
    );
    check('[3a] admin-reassign answers 200 (this is what must open the session)',
      reassigned.status === 200,
      `${reassigned.status} ${JSON.stringify(reassigned.data).slice(0, 160)}`);

    for (let i = 0; i < 16 && !session; i++) {
      await sleep(500);
      const s = await db.query(
        `SELECT cs.*, vn.number AS virtual_number FROM masking.call_sessions cs
           LEFT JOIN masking.virtual_numbers vn ON vn.id = cs.virtual_number_id
          WHERE cs.booking_id = $1 ORDER BY cs.created_at DESC LIMIT 1`,
        [booking.id]
      );
      session = s.rows[0] || null;
    }
    check('[3b] a live masking session row exists for the booking', !!session && ['active', 'grace'].includes(session.status),
      session ? `${session.status} customer=${session.customer_phone} provider=${session.provider_phone}` : 'no row after 8s');
    if (session) {
      check('[3c] the session allocated a virtual number (dial-in needs one)',
        !!session.virtual_number,
        session.virtual_number ? session.virtual_number : 'virtual_number_id IS NULL -> click-to-call only, no dial-in');
      // The partner on the booking is whoever the reassign just put there, and the
      // number the rest of the run must never see in a response is theirs now.
      const nowRow = await db.query(`SELECT provider_id FROM booking.bookings WHERE id = $1`, [booking.id]);
      providerIdAfter = String(nowRow.rows[0]?.provider_id || providerIdAfter);
      const provRow = await db.query(`SELECT phone FROM auth.users WHERE id = public.try_uuid($1)`, [providerIdAfter]);
      digits = String(provRow.rows[0]?.phone || '').replace(/\D/g, '') || digits;
    }
  }

  // ── 4. masking info after the session opened ──────────────────────────────
  const after = await axios.get(`${BASE}/api/masking/bookings/${booking.id}/masking`, as(customerToken));
  check('[4] GET masking reports the session to the customer',
    after.status === 200 && after.data?.available === true && !JSON.stringify(after.data).includes(digits),
    `${after.status} ${JSON.stringify(after.data).slice(0, 160)}`);

  // ── 5. click-to-call ──────────────────────────────────────────────────────
  const call = await axios.post(`${BASE}/api/masking/bookings/${booking.id}/call`, {}, as(customerToken));
  check('[5] POST call initiates a bridged call',
    call.status === 200 && call.data?.status === 'calling' && !!call.data?.callId,
    `${call.status} ${JSON.stringify(call.data).slice(0, 160)}`);
  const cdr = await db.query(
    `SELECT call_status, direction FROM masking.call_logs ORDER BY started_at DESC LIMIT 1`
  );
  check('[5b] the attempt is recorded in masking.call_logs',
    !!cdr.rows[0] && cdr.rows[0].direction === 'click_to_call',
    cdr.rows[0] ? `${cdr.rows[0].direction}/${cdr.rows[0].call_status}` : 'no log row');

  // ── 6. hourly call quota per party per session ────────────────────────────
  let overflow: any = null;
  for (let i = 0; i < 8; i++) {
    const r = await axios.post(`${BASE}/api/masking/bookings/${booking.id}/call`, {}, as(customerToken));
    if (r.status === 429) { overflow = r; break; }
  }
  check('[6] the 6-calls-per-hour ceiling is enforced',
    overflow?.status === 429,
    overflow ? JSON.stringify(overflow.data).slice(0, 120) : '8 more calls were all accepted');

  // ── 7. the other party can call too ───────────────────────────────────────
  const providerCall = await axios.post(`${BASE}/api/masking/bookings/${booking.id}/call`, {}, as(tokenFor(providerIdAfter, 'provider', 0)));
  check('[7] the partner can click-to-call on the same session',
    providerCall.status === 200 || providerCall.status === 429,
    `${providerCall.status} ${JSON.stringify(providerCall.data).slice(0, 140)}`);

  // ── 8. a stranger with a valid token gets nothing ─────────────────────────
  const strangerRow = await db.query(
    `SELECT id, phone FROM auth.users WHERE id <> $1 AND deleted_at IS NULL AND phone IS NOT NULL LIMIT 1`,
    [booking.user_id]
  );
  if (strangerRow.rows[0]) {
    const stranger = await axios.get(`${BASE}/api/masking/bookings/${booking.id}/masking`, as(tokenFor(String(strangerRow.rows[0].id), 'customer', 0)));
    check('[8] a customer not on the booking cannot read the session',
      stranger.status === 403,
      `${stranger.status} ${JSON.stringify(stranger.data).slice(0, 120)}`);
  }

  // ── 9. admin visibility is masked ─────────────────────────────────────────
  const sessions = await axios.get(`${BASE}/api/masking/admin/masking/sessions`, { ...as(adminToken), params: { limit: 10 } });
  const sessTxt = JSON.stringify(sessions.data || {});
  check('[9] admin session list never carries a full number',
    sessions.status === 200 && !sessTxt.includes(digits),
    `${sessions.status} ${sessTxt.slice(0, 160)}`);

  // ── 10. support can block a live session ──────────────────────────────────
  if (sessions.data?.sessions?.[0]) {
    const liveId = sessions.data.sessions[0].id;
    const block = await axios.post(`${BASE}/api/masking/admin/masking/sessions/${liveId}/block`, { blocked: true }, {
      ...as(adminToken), headers: { ...as(adminToken).headers, 'Content-Type': 'application/json' },
    });
    const blocked = await axios.post(`${BASE}/api/masking/bookings/${booking.id}/call`, {}, as(customerToken));
    check('[10] blocking the session stops calls for both parties',
      block.status === 200 && blocked.status === 403,
      `block=${block.status} call=${blocked.status} ${JSON.stringify(blocked.data).slice(0, 120)}`);
    await axios.post(`${BASE}/api/masking/admin/masking/sessions/${liveId}/block`, { blocked: false }, {
      ...as(adminToken), headers: { ...as(adminToken).headers, 'Content-Type': 'application/json' },
    });
  }

  // ── 11. dial-in needs a seeded number pool ────────────────────────────────
  const pool = await axios.get(`${BASE}/api/masking/admin/masking/numbers`, as(adminToken));
  info('[11] virtual number pool:', `${pool.status} ${JSON.stringify(pool.data).slice(0, 200)}`);
  check('[11a] the pool is readable through the admin endpoint', pool.status === 200 && Array.isArray(pool.data?.numbers),
    `${pool.status} ${JSON.stringify(pool.data).slice(0, 120)}`);
  const dial = await axios.post(
    `${BASE}/api/masking/webhooks/telephony/incoming`,
    { From: booking.customer_phone, To: REHEARSAL_NUMBER, CallSid: `REHEARSAL_DIAL_${Date.now()}` },
    { validateStatus: () => true, headers: { 'Content-Type': 'application/json' } }
  );
  info('[11b] dial-in answer:', `${dial.status} ${JSON.stringify(dial.data).slice(0, 200)}`);
  check('[11c] dial-in routes the caller to the other party',
    dial.status === 200 && String(dial.data?.destination || '').length > 8,
    `destination=${dial.data?.destination || '(none)'} - a number must be in the pool BEFORE the session opens`);

  await restoreFixtureProvider();
  await db.end();
  log('');
  log(failures === 0 ? '== MASKING REHEARSAL: ALL CHECKS PASSED ==' : `== MASKING REHEARSAL: ${failures} CHECK(S) FAILED ==`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch(async (err) => {
  console.error(`REHEARSAL CRASHED: ${err.message}`);
  process.exitCode = 1;
});

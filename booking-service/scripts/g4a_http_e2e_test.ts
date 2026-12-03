/**
 * g4a_http_e2e_test.ts — Gate 4A closure condition D.
 *
 * Exercises the FIVE scope-change routes over real HTTP against a running
 * booking-service (default http://127.0.0.1:5014) with REAL PostgreSQL, the
 * real auth-service (protect -> /api/users/me), provider-service
 * (assertAssignedProvider -> /api/providers/me) and catalog-service
 * (getCatalogBatch). Tokens are signed with the shared JWT_SECRET exactly the
 * way auth-service's generateAccessToken does ({ id, role, token_version }).
 *
 * Every step records: HTTP status, response error/message, and DB state
 * before/after (booking money+version, amendment status, snapshot count,
 * payment obligations, refund obligations) — closure evidence for:
 *   request -> quote -> approve/reject/decline, ownership (NOT_OWNER 403),
 *   wrong-provider (NOT_ASSIGNED_PROVIDER 403), stale quote_version 409,
 *   expiry 410, positive delta => AWAITING_PAYMENT with frozen money,
 *   negative delta => ONE pending refund obligation, zero delta => applied
 *   once, and retry-idempotency on every mutation.
 *
 * Run: cd booking-service
 *      npx tsx scripts/g4a_http_e2e_test.ts
 * Fixtures are COMMITTED and tagged G4A-HTTP- (financial snapshots are
 * immutable and remain as audit trail).
 */
import { Client } from 'pg';
import axios from 'axios';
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
const BASE = process.env.G4A_HTTP_BASE || 'http://127.0.0.1:5014';

// Same secret the running services verify with (read from booking-service/.env).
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

async function main() {
  log(`== Gate 4A live HTTP E2E — ${BASE} @ ${new Date().toISOString()} ==`);
  const db = new Client(CFG);
  await db.connect();

  // ── health: the server must be up and the auth chain live ───────────────
  const probe = await axios.post(`${BASE}/api/bookings/x/scope-change/approve`, {}, { validateStatus: () => true });
  check('booking-service reachable; approve is behind protect', probe.status === 401, `status=${probe.status}`);

  // ── committed fixtures ───────────────────────────────────────────────────
  const mkUser = async (name: string, role: string, phone: string) => {
    const r = await db.query(
      `INSERT INTO auth.users (name, phone, role, status, token_version, auth_provider)
       VALUES ($1, $2, $3, 'active', 0, 'local') RETURNING id`, [name, phone, role]);
    return String(r.rows[0].id);
  };
  const tag = Date.now().toString(36).toUpperCase();
  const phoneSeed = () => (Date.now() + Math.floor(Math.random() * 1e6)).toString().slice(-10).replace(/^[0-5]/, '9');
  const cust = await mkUser(`G4A-HTTP-CUST-${tag}`, 'customer', phoneSeed());
  const cust2 = await mkUser(`G4A-HTTP-CUST2-${tag}`, 'customer', phoneSeed());
  const provA = await mkUser(`G4A-HTTP-PROVA-${tag}`, 'provider', phoneSeed());
  const provB = await mkUser(`G4A-HTTP-PROVB-${tag}`, 'provider', phoneSeed());
  for (const p of [provA, provB]) {
    await db.query(`INSERT INTO provider.providers (user_id, status) VALUES ($1, 'active')`, [p]);
  }
  const addr = (await db.query(
    `INSERT INTO auth.addresses (user_id, address_type, house_no_building, address_line_1,
       area_locality, city, district, state, country, pincode, latitude, longitude,
       formatted_address, is_verified, is_default)
     VALUES ($1, 'Home', 'G4A-HTTP', 'e2e fixture', 'evidence', 'Bengaluru', 'Bengaluru',
       'KA', 'IN', '560001', 12.97, 77.59, 'G4A http fixture', false, false)
     RETURNING id`, [cust])).rows[0].id;

  const expensive = (await db.query(
    `SELECT id, base_price, tax_regime FROM catalog.subservices
     WHERE base_price = 6999.00 AND deleted_at IS NULL LIMIT 1`)).rows[0]
    || (await db.query(`SELECT id, base_price, tax_regime FROM catalog.subservices WHERE base_price > 3000 AND deleted_at IS NULL ORDER BY base_price DESC LIMIT 1`)).rows[0];
  const cheap = (await db.query(
    `SELECT id, base_price FROM catalog.subservices WHERE base_price BETWEEN 99 AND 200 AND deleted_at IS NULL ORDER BY base_price ASC LIMIT 1`)).rows[0];
  const S = Number(expensive.base_price);
  log(`   fixtures: cust=${cust.slice(0,8)} provA=${provA.slice(0,8)} subservice=${expensive.id.slice(0,8)} base=${S} cheap=${cheap.id.slice(0,8)}@${cheap.base_price}`);

  const mkBooking = async (bkTag: string) => {
    const r = await db.query(
      `INSERT INTO booking.bookings (booking_id, user_id, provider_id, subservice_id, address_id,
         scheduled_at, booking_time, status, payment_status, finance_status,
         service_price, payable_amount, payment_method)
       VALUES ($2, $1, $3, $4, $5, NOW() + INTERVAL '1 day', '12:00', 'confirmed', 'completed', 'pending',
         $6, $7, 'prepaid')
       RETURNING id, version`,
      [cust, `G4A-HTTP-${bkTag}-${tag}`, provA, expensive.id, addr, S, S + 49]);
    const bk = r.rows[0];
    await db.query(
      `INSERT INTO booking.booking_financial_snapshots (booking_id, snapshot_version,
         base_price, customer_payable, platform_fee, commission_pct, tax_regime, reason)
       VALUES ($1, 1, $2, $3, 49, 15.0, $4, 'G4A-HTTP initial snapshot')`,
      [bk.id, S, S + 49, expensive.tax_regime]);
    return bk;
  };

  const state = async (bookingId: string) => {
    const bk = (await db.query(
      `SELECT version, payable_amount, service_price FROM booking.bookings WHERE id=$1`, [bookingId])).rows[0];
    const snap = (await db.query(
      `SELECT count(*)::int c, COALESCE(max(snapshot_version),0)::int m FROM booking.booking_financial_snapshots WHERE booking_id=$1`, [bookingId])).rows[0];
    const pays = (await db.query(
      `SELECT count(*)::int c FROM booking.booking_amendment_payments WHERE booking_id=$1`, [bookingId])).rows[0].c;
    const refs = (await db.query(
      `SELECT count(*)::int c FROM booking.booking_amendment_refunds WHERE booking_id=$1`, [bookingId])).rows[0].c;
    return `bk(v=${bk.version},pay=${bk.payable_amount},gross=${bk.service_price}) snaps=${snap.c}(max v${snap.m}) payments=${pays} refunds=${refs}`;
  };

  const H = (id: string, role: string) => ({ headers: { Authorization: `Bearer ${token(id, role)}` } });
  const post = async (bookingId: string, action: string, body: any, auth: any) =>
    axios.post(`${BASE}/api/bookings/${bookingId}/scope-change/${action}`, body, { ...auth, validateStatus: () => true });
  const summarize = (r: any) => {
    const j = r.data || {};
    return `http=${r.status} ${j.error ? `error=${j.error}` : ''}${j.message ? ` msg="${String(j.message).slice(0, 60)}"` : ''}${j.code ? ` code=${j.code}` : ''}`;
  };

  // ══ BK1: authorization matrix + positive delta + replay ══════════════════
  log('\n-- BK1: authz chain, positive delta => AWAITING_PAYMENT, replay idempotency --');
  const bk1 = await mkBooking('B1');
  const items1 = [{ subservice_id: expensive.id, quantity: 2 }];

  let r = await post(bk1.id, 'request', { items: items1, reason: 'add a second room' }, H(cust, 'customer'));
  log(`   request(customer):  ${summarize(r)}`);
  check('BK1 customer request => 201', r.status === 201);

  r = await post(bk1.id, 'quote', {}, H(provB, 'provider'));
  log(`   quote(wrong provider): ${summarize(r)}`);
  check('BK1 quote by NON-ASSIGNED provider => 403 NOT_ASSIGNED_PROVIDER', r.status === 403 && r.data.error === 'NOT_ASSIGNED_PROVIDER');

  r = await post(bk1.id, 'quote', {}, H(provA, 'provider'));
  log(`   quote(assigned): ${summarize(r)}`);
  check('BK1 quote by assigned provider => 200', r.status === 200);
  const quoted = r.data?.amendment || {};
  check('BK1 quote is server-priced with breakdown + unvalidated schedule (4B note)',
    !!quoted.proposed_snapshot?.breakdown && quoted.proposed_snapshot?.schedule_impact?.validated === false);
  const qv = quoted.quote_version ?? 1;

  r = await post(bk1.id, 'approve', { quote_version: qv }, H(cust2, 'customer'));
  log(`   approve(non-owner): ${summarize(r)}`);
  check('BK1 approve by NON-OWNER customer => 403 NOT_OWNER', r.status === 403 && r.data.error === 'NOT_OWNER');

  r = await post(bk1.id, 'approve', { quote_version: qv + 5 }, H(cust, 'customer'));
  log(`   approve(stale quote_version): ${summarize(r)}`);
  check('BK1 stale quote_version => 409 STALE_QUOTE', r.status === 409 && r.data.error === 'STALE_QUOTE');

  const before1 = await state(bk1.id);
  r = await post(bk1.id, 'approve', { quote_version: qv }, H(cust, 'customer'));
  const after1 = await state(bk1.id);
  log(`   approve(positive delta): ${summarize(r)}\n     before: ${before1}\n     after:  ${after1}`);
  check('BK1 positive delta => 202 awaiting verified payment capture', r.status === 202 && /awaiting verified payment capture/.test(r.data.message || ''));
  const moneyOf = (s: string) => (s.match(/bk\([^)]*\)/) || [''])[0];
  check('BK1 positive delta froze booking money row (version+payable+snapshot untouched)',
    moneyOf(after1) === moneyOf(before1) && /snaps=1\(max v1\)/.test(after1));
  const pmt = (await db.query(
    `SELECT status, amount, method FROM booking.booking_amendment_payments WHERE booking_id=$1`, [bk1.id])).rows;
  check('BK1 exactly ONE online payment obligation, no snapshot, no refund',
    pmt.length === 1 && pmt[0].method === 'online' && /refunds=0/.test(after1));

  r = await post(bk1.id, 'approve', { quote_version: qv }, H(cust, 'customer'));
  log(`   approve(replay): ${summarize(r)}`);
  check('BK1 replay of the 202 approval => 409 with no second obligation',
    r.status === 409 && (await state(bk1.id)) === after1);

  // ══ BK2: expiry, decline, zero delta applied once ═══════════════════════
  log('\n-- BK2: expiry 410, decline off-ramp, zero delta applies exactly once --');
  const bk2 = await mkBooking('B2');
  await post(bk2.id, 'request', { items: [{ subservice_id: expensive.id, quantity: 1 }], reason: 'same scope' }, H(provA, 'provider'));
  r = await post(bk2.id, 'quote', {}, H(provA, 'provider'));
  log(`   request(provider role)+quote: ${summarize(r)}`);
  check('BK2 provider may request; quote succeeds', r.status === 200);
  const qv2 = (r.data?.amendment || {}).quote_version ?? 1;

  await db.query(
    `UPDATE booking.booking_amendments SET expires_at = NOW() - INTERVAL '1 minute' WHERE booking_id = $1 AND status='quoted'`, [bk2.id]);
  const before2 = await state(bk2.id);
  r = await post(bk2.id, 'approve', { quote_version: qv2 }, H(cust, 'customer'));
  log(`   approve(expired): ${summarize(r)}`);
  check('BK2 expired quote => 410 QUOTE_EXPIRED and no state change',
    r.status === 410 && r.data.error === 'QUOTE_EXPIRED' && (await state(bk2.id)) === before2);

  // A quote the 410 path flipped to 'expired' is a TERMINAL status: declining
  // it is correctly refused (409 NO_QUOTE) — the off-ramp only serves an
  // OPEN 'quoted' amendment. Proof: fresh quote, then decline => 200.
  r = await post(bk2.id, 'decline', {}, H(cust, 'customer'));
  log(`   decline(expired amendment): ${summarize(r)}`);
  check('BK2 decline of an expired (terminal) quote => 409 NO_QUOTE, money frozen',
    r.status === 409 && r.data.error === 'NO_QUOTE' && (await state(bk2.id)) === before2);

  await post(bk2.id, 'request', { items: [{ subservice_id: expensive.id, quantity: 1 }], reason: 're-request for decline off-ramp' }, H(provA, 'provider'));
  r = await post(bk2.id, 'quote', {}, H(provA, 'provider'));
  const beforeDecline = await state(bk2.id);
  r = await post(bk2.id, 'decline', {}, H(cust, 'customer'));
  log(`   decline(quoted amendment): ${summarize(r)}`);
  check('BK2 decline of a live quote => 200 customer_declined, money frozen',
    r.status === 200 && (await state(bk2.id)) === beforeDecline);

  await post(bk2.id, 'request', { items: [{ subservice_id: expensive.id, quantity: 1 }], reason: 're-request same scope' }, H(cust, 'customer'));
  r = await post(bk2.id, 'quote', {}, H(provA, 'provider'));
  const qv2b = (r.data?.amendment || {}).quote_version ?? 1;
  const delta2 = Number(r.data?.amendment?.delta_amount ?? r.data?.delta?.customerPayableDelta ?? NaN);
  log(`   re-request+quote(zero delta): http=${r.status} delta=${delta2}`);
  const before2z = await state(bk2.id);
  r = await post(bk2.id, 'approve', { quote_version: qv2b }, H(cust, 'customer'));
  const after2 = await state(bk2.id);
  log(`   approve(zero delta): ${summarize(r)}\n     before: ${before2z}\n     after:  ${after2}`);
  if (delta2 === 0) {
    check('BK2 zero delta => 200 applied atomically with snapshot v2, money unchanged',
      r.status === 200 && /Scope change applied/.test(r.data.message || '') && /snaps=2\(max v2\)/.test(after2) && /payments=0 refunds=0/.test(after2));
    r = await post(bk2.id, 'approve', { quote_version: qv2b }, H(cust, 'customer'));
    log(`   approve(replay): ${summarize(r)}`);
    check('BK2 replay of zero-delta apply => 409, still exactly 2 snapshots',
      r.status === 409 && (await state(bk2.id)) === after2);
  } else {
    check(`BK2 zero-delta scenario drifted (server quoted delta=${delta2}) — gating for its actual sign`,
      (delta2 > 0 ? r.status === 202 : r.status === 200), `http=${r.status}`);
  }

  // ══ BK3: negative delta => ONE pending refund obligation ═════════════════
  log('\n-- BK3: negative delta applies now + pending refund obligation (never completed) --');
  const bk3 = await mkBooking('B3');
  await post(bk3.id, 'request', { items: [{ subservice_id: cheap.id, quantity: 1 }], reason: 'downgrade scope' }, H(cust, 'customer'));
  r = await post(bk3.id, 'quote', {}, H(provA, 'provider'));
  const qv3 = (r.data?.amendment || {}).quote_version ?? 1;
  const delta3 = Number(r.data?.amendment?.delta_amount ?? NaN);
  log(`   quote(smaller scope): http=${r.status} delta=${delta3}`);
  const before3 = await state(bk3.id);
  r = await post(bk3.id, 'approve', { quote_version: qv3 }, H(cust, 'customer'));
  const after3 = await state(bk3.id);
  log(`   approve(negative delta): ${summarize(r)}\n     before: ${before3}\n     after:  ${after3}`);
  check('BK3 negative delta => 200 applied; refund OBLIGATION created (pending only)',
    r.status === 200 && /refund obligation/i.test(r.data.message || '') && r.data.refund?.status === 'pending');
  const refs3 = (await db.query(
    `SELECT amount, status FROM booking.booking_amendment_refunds WHERE booking_id=$1`, [bk3.id])).rows;
  check('BK3 exactly ONE obligation with positive amount', refs3.length === 1 && Number(refs3[0].amount) > 0 && refs3[0].status === 'pending');
  check('BK3 payable reduced by exactly the quoted delta',
    Number(after3.match(/pay=([\d.]+)/)?.[1] ?? NaN) === Number(before3.match(/pay=([\d.]+)/)?.[1] ?? NaN) + delta3);
  r = await post(bk3.id, 'approve', { quote_version: qv3 }, H(cust, 'customer'));
  log(`   approve(replay): ${summarize(r)}`);
  check('BK3 replay => 409, no second obligation/snapshot', r.status === 409 && (await state(bk3.id)) === after3);

  // ══ BK4: provider rejects a requested scope change ══════════════════════
  log('\n-- BK4: provider reject off-ramp --');
  const bk4 = await mkBooking('B4');
  const before4 = await state(bk4.id);
  await post(bk4.id, 'request', { items: [{ subservice_id: expensive.id, quantity: 3 }], reason: 'much bigger' }, H(cust, 'customer'));
  r = await post(bk4.id, 'reject', {}, H(provA, 'provider'));
  log(`   reject(assigned provider): ${summarize(r)}`);
  check('BK4 provider reject => 200 provider_rejected, money frozen',
    r.status === 200 && (await state(bk4.id)) === before4);

  // ══ final integrity scan ════════════════════════════════════════════════
  log('\n-- final DB integrity --');
  const dup = (await db.query(
    `SELECT booking_id, snapshot_version FROM booking.booking_financial_snapshots GROUP BY 1,2 HAVING count(*)>1`)).rows;
  check('no duplicate snapshot versions after HTTP run', dup.length === 0);
  const completedRefunds = (await db.query(
    `SELECT count(*)::int c FROM booking.booking_amendment_refunds WHERE status <> 'pending'`)).rows[0].c;
  check('no refund obligation reported as completed in Gate 4A', completedRefunds === 0);
  const paidPositives = (await db.query(
    `SELECT count(*)::int c FROM booking.booking_amendment_payments p
     JOIN booking.booking_amendments a ON a.id = p.amendment_id
     WHERE a.status = 'applied' AND p.status <> 'captured'`)).rows[0].c;
  check('no positive-delta amendment marked applied before verified capture', paidPositives === 0);

  await db.end();
  log(`\n== ${failures === 0 ? 'ALL HTTP CHECKS PASSED' : `${failures} CHECK(S) FAILED`} ==`);
  fs.writeFileSync(path.resolve(__dirname, '..', '..', 'dump', 'g4a-http-evidence.log'), logLines.join('\n') + '\n');
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });

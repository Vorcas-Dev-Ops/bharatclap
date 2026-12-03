/**
 * verify_otp_delivery.js — is OTP delivery actually observable, or still a guess?
 *
 * The bug this guards against: send-otp persisted a challenge, answered
 * "OTP sent successfully", and fired the MSG91 call with
 * `void … .catch(console.error)`. MSG91 answers `type: success` for a request it
 * has merely ACCEPTED, so an outage (418 IP not whitelisted, 203 sender/DLT, 400
 * archived template) was indistinguishable from a delivered SMS — in the UI, in
 * the logs and in the database.
 *
 * Now every dispatch writes its real outcome onto auth.otp_challenges. This
 * script drives one live OTP and asserts the bookkeeping is consistent with what
 * the caller was told. It never asserts a particular provider verdict: whatever
 * MSG91 says is the finding.
 *
 *   node scripts/verify_otp_delivery.js            # via the gateway (the real path)
 *   OTP_TARGET=direct node scripts/verify_otp_delivery.js
 *   TEST_PHONE=98xxxxxxxx node scripts/verify_otp_delivery.js
 *
 * A real SMS is attempted against TEST_PHONE (default: a reserved-looking test
 * number, so the provider outcome is itself informative).
 */

'use strict';

const path = require('path');
const assert = require('assert');
const { Client } = require('pg');

require(path.resolve(__dirname, '../auth-service/node_modules/dotenv')).config({
  path: path.resolve(__dirname, '../auth-service/.env'),
});

const PG_URI = process.env.PG_URI || 'postgresql://postgres:postgres@localhost:5432/bharatclap_migration_test';
const GATEWAY = process.env.GATEWAY_URL || 'http://127.0.0.1:5000';
const AUTH = process.env.AUTH_SERVICE_URL || 'http://127.0.0.1:5001';
const BASE = process.env.OTP_TARGET === 'direct' ? AUTH : GATEWAY;
const TEST_PHONE = process.env.TEST_PHONE || '9999999999';

const STATUSES = new Set(['pending', 'accepted', 'failed', 'skipped']);

/** Rows settle in the background when the provider outlives the observe window. */
const SETTLE_POLL_MS = 500;
const SETTLE_TIMEOUT_MS = 15000;

async function postSendOtp(client) {
  const send = async () => {
    const started = Date.now();
    const res = await fetch(`${BASE}/api/users/send-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: TEST_PHONE, useEmail: false }),
      signal: AbortSignal.timeout(30000),
    });
    const text = await res.text();
    let body = {};
    try { body = JSON.parse(text); } catch (_) { /* non-JSON 5xx */ }
    return { res, body, text, ms: Date.now() - started };
  };

  let out = await send();
  if (out.res.status === 429) {
    const wait = Math.min(Number(out.body.retryAfter) || 30, 35) + 1;
    console.log(`    resend cooldown active, waiting ${wait}s`);
    await new Promise((r) => setTimeout(r, wait * 1000));
    out = await send();
  }
  return out;
}

async function readChallenge(client) {
  // Challenges store the canonical identifier (+91XXXXXXXXXX); match on the
  // national number so the caller can pass it in any of the shapes users do.
  const res = await client.query(
    `SELECT id, identifier, purpose, delivery_channel, delivery_status,
            delivery_provider_id, delivery_provider_code, delivery_error,
            delivery_attempts, delivered_at, created_at
       FROM auth.otp_challenges
      WHERE RIGHT(REGEXP_REPLACE(identifier, '[^0-9]', '', 'g'), 10) = $1
      ORDER BY created_at DESC
      LIMIT 1`,
    [TEST_PHONE.replace(/\D/g, '').slice(-10)]
  );
  return res.rows[0] || null;
}

async function waitForSettled(client) {
  const deadline = Date.now() + SETTLE_TIMEOUT_MS;
  let row = await readChallenge(client);
  while (row && row.delivery_status === 'pending' && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, SETTLE_POLL_MS));
    row = await readChallenge(client);
  }
  return row;
}

function assertRowIsInternallyConsistent(row, label) {
  assert.ok(['sms', 'email'].includes(row.delivery_channel), `${label}: unexpected channel ${row.delivery_channel}`);
  assert.ok(STATUSES.has(row.delivery_status), `${label}: unexpected status ${row.delivery_status}`);
  assert.ok(row.delivery_attempts >= 1, `${label}: attempted but delivery_attempts=${row.delivery_attempts}`);

  if (row.delivery_status === 'accepted') {
    assert.ok(row.delivered_at, `${label}: accepted without delivered_at`);
    assert.strictEqual(row.delivery_error, null, `${label}: accepted but carries an error`);
  }
  if (row.delivery_status === 'failed') {
    assert.ok(row.delivery_error, `${label}: failed without a recorded reason`);
    assert.strictEqual(row.delivered_at, null, `${label}: failed but marked delivered`);
  }
  assert.ok(
    row.delivery_status !== 'pending',
    `${label}: still pending after ${SETTLE_TIMEOUT_MS}ms — the provider never answered and the row was never settled`
  );
}

async function main() {
  const client = new Client({ connectionString: PG_URI });
  await client.connect();

  console.log(`Target: ${BASE}  identifier: ${TEST_PHONE}\n`);

  // ── [1] the request path is healthy and answers within the client budget ──
  const { res, body, text, ms } = await postSendOtp(client);
  console.log(`[1] POST /api/users/send-otp -> ${res.status} in ${ms}ms`);
  assert.strictEqual(res.status, 200, `expected 200, got ${res.status}: ${text.slice(0, 300)}`);
  assert.ok(ms < 15000, `took ${ms}ms, at/beyond the 15s gateway ceiling - that is the 408 race`);
  assert.ok(
    ms < 12000,
    `took ${ms}ms; MSG91 must be observed for at most OTP_DELIVERY_OBSERVE_MS before we answer`
  );

  // ── [2] the response now carries a delivery verdict, not just a success claim ──
  console.log(`[2] response delivery = ${JSON.stringify(body.delivery)}`);
  assert.ok(
    Object.prototype.hasOwnProperty.call(body, 'delivery'),
    'send-otp must report a delivery status alongside its message'
  );
  assert.ok(STATUSES.has(body.delivery), `unknown delivery status ${body.delivery}`);

  // ── [3] the claim and the stored outcome cannot contradict each other ──
  // This is the exact invariant that the fire-and-forget version violated: a
  // rejected MSG91 request still returned "OTP sent successfully".
  const settled = await waitForSettled(client);
  assert.ok(settled, 'no otp_challenges row was written for this identifier');
  assertRowIsInternallyConsistent(settled, '[3]');
  console.log(
    `[3] stored: ${settled.delivery_channel}/${settled.delivery_status} ` +
    `attempts=${settled.delivery_attempts} request_id=${settled.delivery_provider_id || 'n/a'} ` +
    `code=${settled.delivery_provider_code || 'n/a'} error=${settled.delivery_error || 'n/a'}`
  );

  if (settled.delivery_status === 'failed') {
    assert.ok(
      !/sent successfully/i.test(body.message || ''),
      `[3] the user was told "${body.message}" while delivery failed — the original lie is back`
    );
    console.log(`    message shown to the user: "${body.message}"`);
  } else {
    assert.ok(/sent successfully/i.test(body.message || ''), '[3] a delivered OTP must still read as success');
  }

  // ── [4] request_id survives when MSG91 accepted the send ──
  // Without it there is no way to ask MSG91 what happened to that SMS.
  if (settled.delivery_status === 'accepted' && settled.delivery_channel === 'sms') {
    assert.ok(
      settled.delivery_provider_id,
      '[4] SMS accepted but no request_id stored — the delivery report is unreachable'
    );
    console.log(`[4] request_id persisted: ${settled.delivery_provider_id}`);
  } else {
    console.log(`[4] skipped (status=${settled.delivery_status}, channel=${settled.delivery_channel})`);
  }

  // ── [5] numbers written with the Indian trunk prefix reach the provider dialable ──
  // "09876543210" is 11 digits; MSG91 takes it, accepts the request, delivers nothing.
  require(path.resolve(__dirname, '../auth-service/node_modules/ts-node')).register({
    transpileOnly: true,
    compilerOptions: { module: 'commonjs', esModuleInterop: true },
  });
  const { formatMobile } = require('../auth-service/src/utils/msg91');
  const cases = [
    ['9876543210', '919876543210'],
    ['09876543210', '919876543210'],
    ['+91 98765 43210', '919876543210'],
    ['919876543210', '919876543210'],
  ];
  for (const [input, expected] of cases) {
    const got = formatMobile(input);
    assert.strictEqual(got, expected, `[5] formatMobile("${input}") = ${got}, expected ${expected}`);
  }
  console.log(`[5] formatMobile normalises ${cases.length} number shapes to a dialable 91-prefixed string`);

  console.log('\n=== OTP DELIVERY ACCOUNTING VERIFIED ===');
  console.log(
    settled.delivery_status === 'accepted'
      ? 'MSG91 accepted the send. Check its delivery report / Send Log for the actual handset.'
      : settled.delivery_status === 'skipped'
        ? 'No provider configured: nothing left the process, and the row says so.'
        : `MSG91 refused: code ${settled.delivery_provider_code || 'n/a'} - ${settled.delivery_error}`
  );

  await client.end();
}

main().catch((err) => {
  console.error('\nFAILED:', err.message);
  process.exit(1);
});

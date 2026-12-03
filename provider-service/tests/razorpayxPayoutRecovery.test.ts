import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';
import {
  postPayoutPaid,
  resolveWebhookSecret,
  isPlaceholderSecret,
  isUsableWebhookSecret,
  describeWebhookSecretFailure,
} from '@bharatclap/shared';
import { processRazorpayPayoutWebhookEvent } from '../src/services/payoutWebhookProcessor';
import {
  classifyFailure,
  normalizePayoutReference,
  razorpayXService,
  RAZORPAYX_BANK_FAILURE_CODES,
} from '../src/services/razorpayXService';
import {
  processSingleSettlementPayout,
  readAttemptReference,
  reconcileStuckPayouts,
} from '../src/services/batchSettlementProcessor';
import { getDb } from '../src/config/db';

/**
 * RazorpayX payout recovery — Phase 2 regression tests.
 *
 * Covers the five Phase 2 findings:
 *
 *   C4  a payout that the bank reverses after it was marked paid is unwound:
 *       the books are mirrored, the COD dues that were netted against the
 *       payout are given back, the partner's wallet is clawed back, and an
 *       admin can re-open the settlement
 *   C6  every transition into a terminal failure gives the wallet debit back,
 *       whatever the payout was before
 *   H1  a missing or `<placeholder>` webhook secret fails closed, and the
 *       Razorpay API key secret is never used as a webhook secret
 *   C5  a configuration error never rejects the partner's bank details
 *   H4  a timed-out payout keeps its request reference and is reconciled
 *       against the gateway instead of being retried blindly
 *
 * The database-backed tests run against a disposable PostgreSQL database.
 * Point TEST_DATABASE_URL at one; otherwise PG_URI, otherwise the local
 * default. When no database is reachable the tests skip instead of failing,
 * so the suite still runs on a machine without Postgres.
 *
 * No Razorpay credentials are used and no payout is ever sent: the gateway
 * side is either the built-in mock (which can never answer) or an injected
 * stub.
 */

const DB_URL =
  process.env.TEST_DATABASE_URL ||
  process.env.PG_URI ||
  'postgresql://postgres:postgres@localhost:5432/bharatclap_migration_test';

/**
 * provider-service builds its own pool from PG_URI/DATABASE_URL the first
 * time it is used. The tests below call the real services (the reversal
 * recovery, the reconciliation cron, the payout admin endpoint), so that pool
 * has to point at the same disposable database as this file's pool.
 */
process.env.PG_URI = DB_URL;

/**
 * The gateway side is pinned to the built-in mock. A test must never send a
 * request to Razorpay, whatever credentials happen to sit in the environment
 * of the machine that runs it. The mock can never confirm a payout, which is
 * exactly the "the gateway does not know what happened" case the recovery has
 * to survive.
 */
process.env.RAZORPAY_KEY_ID = 'rzp_test_mock_key';
process.env.RAZORPAY_KEY_SECRET = 'mock_secret_key';

/**
 * `socketService` opens three Redis connections when it is imported (the
 * wallet ledger pulls it in for `emitToUser`). Those connections would keep
 * the test process alive forever, and none of the tests needs Redis. The
 * module is replaced with an inert stub before anything imports it.
 */
const ioredisPath = require.resolve('ioredis');
class InertRedis {
  status = 'end';
  constructor(public url?: string, public options?: any) {}
  on(_event: string, _handler: (...args: any[]) => void) { return this; }
  once(_event: string, _handler: (...args: any[]) => void) { return this; }
  off() { return this; }
  duplicate() { return new InertRedis(this.url, this.options); }
  async quit() { return 'OK'; }
  async disconnect() { return undefined; }
  async ping() { return 'PONG'; }
}
require.cache[ioredisPath] = {
  id: ioredisPath,
  filename: ioredisPath,
  loaded: true,
  exports: InertRedis,
  children: [],
  paths: [],
} as any;

// These modules reach the socket service through the wallet ledger, so they
// are loaded after the stub above.
const {
  PAYOUT_TERMINAL_FAILURE_STATUSES,
  PAYOUT_VALID_TRANSITIONS,
  requiresWalletRefund,
  updatePayoutStatus,
} = require('../src/controllers/payoutController');
const {
  recoverReversedSettlement,
  restoreReversedSettlementClawback,
  readConsumedDues,
  countSettlementReversals,
} = require('../src/services/payoutReversalRecovery');
const { postPayoutReversalJournal } = require('../src/utils/payoutJournal');

/** Every fixture row carries this prefix so the cleanup is exact. */
const FIXTURE_PREFIX = 'TEST-RAZORPAYX-REC-';

/**
 * A per-run marker inside the fixture prefix. A test process that is killed
 * never reaches the `after` hook, so its rows survive; the run marker keeps
 * the ids of this run unique so a leftover row can never be mistaken for a
 * row this run already created.
 */
const RUN_MARKER = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

let pool: Pool | null = null;
let dbReady = false;

const payoutEvent = (event: string, entity: Record<string, any>) => ({
  event,
  payload: { payout: { entity } },
});

// ── Fixture helpers ────────────────────────────────────────────────────────

interface ProviderFixtureOptions {
  walletBalance?: number;
  codDueBalance?: number;
  bankStatus?: string;
  fundAccountId?: string | null;
  accountStatus?: string | null;
}

/**
 * Insert a provider with a wallet and a verified bank account. The fixture
 * connection disables the FK triggers for the insert only, so no user, booking
 * or settlement graph has to exist around it.
 */
async function insertProviderFixture(opts: ProviderFixtureOptions = {}): Promise<string> {
  const client = await pool!.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL session_replication_role = replica');
    const inserted = await client.query(
      `INSERT INTO provider.providers (
         user_id, wallet_balance, cod_due_balance, legacy_mongo_id,
         razorpay_fund_account_id, razorpay_account_status
       ) VALUES (
         gen_random_uuid(), $1, $2, $3, $4, $5
       ) RETURNING id`,
      [
        opts.walletBalance ?? 1000,
        opts.codDueBalance ?? 0,
        `${FIXTURE_PREFIX}${RUN_MARKER}-prov-${Math.random().toString(36).slice(2, 8)}`,
        opts.fundAccountId === undefined ? 'fa_test_fixture' : opts.fundAccountId,
        opts.accountStatus === undefined ? 'VERIFIED' : opts.accountStatus,
      ]
    );
    const id = String(inserted.rows[0].id);

    await client.query(
      `INSERT INTO provider.wallets (provider_id, balance, currency, fencing_token, version)
       VALUES ($1, $2, 'INR', 0, 1)`,
      [id, opts.walletBalance ?? 1000]
    );

    await client.query(
      `INSERT INTO provider.provider_bank_details (
         provider_id, account_holder_name, ifsc_code, account_number_encrypted, status
       ) VALUES ($1, 'Test Partner', 'TESTIFSC0000001', 'enc:test-account', $2)`,
      [id, opts.bankStatus ?? 'verified']
    );

    await client.query('COMMIT');
    return id;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

interface SettlementFixtureOptions {
  providerId: string;
  status?: string;
  paymentType?: string;
  netPayable?: number;
  codOffset?: number;
  codDueAmount?: number;
  payoutReferenceId?: string | null;
  payoutUtr?: string | null;
  payoutAttempts?: number;
  auditTrail?: any[];
  isLocked?: boolean;
  updatedAt?: Date;
}

async function insertSettlementFixture(opts: SettlementFixtureOptions): Promise<string> {
  const client = await pool!.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL session_replication_role = replica');
    const inserted = await client.query(
      `INSERT INTO provider.provider_settlements (
         provider_id, booking_id, booking_display_id, payment_type,
         gross_amount, commission_percentage, commission_amount, gst_on_commission,
         net_payable_amount, cod_offset_amount, cod_due_amount, status,
         payout_reference_id, payout_utr, payout_completed_at, payout_attempts,
         audit_trail, is_locked, updated_at
       ) VALUES (
         $1, gen_random_uuid(), $2, $3,
         1000, 10, 100, 18,
         $4, $5, $6, $7,
         $8, $9, NOW(), $10,
         $11::jsonb, $12, COALESCE($13::timestamptz, NOW())
       ) RETURNING id`,
      [
        opts.providerId,
        `${FIXTURE_PREFIX}${RUN_MARKER}-${Math.random().toString(36).slice(2, 8)}`,
        opts.paymentType ?? 'online',
        opts.netPayable ?? 900,
        opts.codOffset ?? 0,
        opts.codDueAmount ?? 0,
        opts.status ?? 'processing',
        opts.payoutReferenceId ?? null,
        opts.payoutUtr ?? null,
        opts.payoutAttempts ?? 0,
        JSON.stringify(opts.auditTrail ?? []),
        opts.isLocked ?? false,
        opts.updatedAt ? opts.updatedAt.toISOString() : null,
      ]
    );
    await client.query('COMMIT');
    return String(inserted.rows[0].id);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function readSettlement(id: string) {
  const res = await pool!.query(
    `SELECT id, provider_id, status, payout_utr, payout_reference_id, payout_completed_at,
            payout_idempotency_key, payout_attempts, cod_offset_amount, cod_due_amount,
            net_payable_amount, is_locked, audit_trail
     FROM provider.provider_settlements WHERE id = $1`,
    [id]
  );
  return res.rows[0];
}

/**
 * Delete every row this file may have created.
 *
 * The accounting tables carry immutability triggers and the financial tables
 * carry restrictive foreign keys, so the cleanup runs with the triggers
 * disabled. It is a disposable database.
 */
async function cleanupFixtures() {
  if (!pool) return;
  const client = await pool.connect();
  try {
    await client.query('SET session_replication_role = replica');
    await client.query(
      `DELETE FROM accounting.journal_lines
       WHERE journal_entry_id IN (
         SELECT je.id FROM accounting.journal_entries je
         JOIN provider.provider_settlements s ON s.id = je.settlement_id
         WHERE s.booking_display_id LIKE $1
       )`,
      [`${FIXTURE_PREFIX}%`]
    );
    await client.query(
      `DELETE FROM accounting.journal_entries je
       USING provider.provider_settlements s
       WHERE je.settlement_id = s.id AND s.booking_display_id LIKE $1`,
      [`${FIXTURE_PREFIX}%`]
    );
    await client.query(
      `DELETE FROM provider.settlement_payout_attempts
       WHERE settlement_id IN (
         SELECT id FROM provider.provider_settlements WHERE booking_display_id LIKE $1
       )`,
      [`${FIXTURE_PREFIX}%`]
    );
    await client.query(
      `DELETE FROM provider.razorpay_payout_webhooks WHERE event_id LIKE $1`,
      [`${FIXTURE_PREFIX}%`]
    );
    await client.query(
      `DELETE FROM provider.wallet_audit_logs
       WHERE provider_id IN (SELECT id FROM provider.providers WHERE legacy_mongo_id LIKE $1)`,
      [`${FIXTURE_PREFIX}%`]
    );
    await client.query(
      `DELETE FROM provider.wallet_transactions
       WHERE provider_id IN (SELECT id FROM provider.providers WHERE legacy_mongo_id LIKE $1)`,
      [`${FIXTURE_PREFIX}%`]
    );
    await client.query(
      `DELETE FROM provider.wallet_outbox
       WHERE provider_id IN (SELECT id FROM provider.providers WHERE legacy_mongo_id LIKE $1)`,
      [`${FIXTURE_PREFIX}%`]
    );
    await client.query(
      `DELETE FROM provider.payouts
       WHERE provider_id IN (SELECT id FROM provider.providers WHERE legacy_mongo_id LIKE $1)`,
      [`${FIXTURE_PREFIX}%`]
    );
    await client.query(
      `DELETE FROM provider.wallets
       WHERE provider_id IN (SELECT id FROM provider.providers WHERE legacy_mongo_id LIKE $1)`,
      [`${FIXTURE_PREFIX}%`]
    );
    await client.query(
      `DELETE FROM provider.provider_bank_details
       WHERE provider_id IN (SELECT id FROM provider.providers WHERE legacy_mongo_id LIKE $1)`,
      [`${FIXTURE_PREFIX}%`]
    );
    await client.query(
      `DELETE FROM provider.provider_settlements WHERE booking_display_id LIKE $1`,
      [`${FIXTURE_PREFIX}%`]
    );
    await client.query(
      `DELETE FROM provider.providers WHERE legacy_mongo_id LIKE $1`,
      [`${FIXTURE_PREFIX}%`]
    );
    // The administrator fixtures live in auth.admins, the partner fixtures in
    // auth.users. They are referenced by provider.payouts, so they are deleted
    // last.
    await client.query(
      `DELETE FROM auth.admins WHERE email LIKE $1`,
      [`${FIXTURE_PREFIX}%`]
    );
    await client.query(
      `DELETE FROM auth.users WHERE email LIKE $1`,
      [`${FIXTURE_PREFIX}%`]
    );
  } finally {
    client.release();
  }
}

/**
 * A partner account in auth.users - the requester of a payout.
 *
 * `provider.payouts.requested_by` is a foreign key to auth.users, so a payout
 * that can really be updated needs a requester that really exists.
 */
async function insertUserFixture(email: string): Promise<string> {
  const res = await pool!.query(
    `INSERT INTO auth.users (name, email, role)
     VALUES ('Test Partner', $1, 'provider')
     RETURNING id`,
    [email]
  );
  return String(res.rows[0].id);
}

/**
 * An administrator account in auth.admins.
 *
 * The approver of a payout IS an administrator: `provider.payouts.approved_by`
 * is a foreign key to auth.admins (migration 096 re-pointed it there, because
 * migration 035 moved the administrators out of auth.users). An administrator
 * that does not exist there can never approve a payout.
 */
async function insertAdminFixture(email: string, id?: string): Promise<string> {
  const res = await pool!.query(
    `INSERT INTO auth.admins (id, name, email, password_hash, admin_role, status)
     VALUES (COALESCE($1::uuid, gen_random_uuid()), 'Test Administrator', $2,
             'not-a-real-password-hash', 'finance_admin', 'active')
     RETURNING id`,
    [id || null, email]
  );
  return String(res.rows[0].id);
}

/**
 * Insert a payout with a real requester and a real approver, so the row can
 * be updated: both foreign keys are checked on every write.
 */
interface PayoutFixtureOptions {
  providerId: string;
  amount?: number;
  status?: string;
  payoutReference: string;
  requesterId?: string;
  /** `null` creates a payout that has not been approved yet. */
  approverId?: string | null;
}

async function insertPayoutFixture(opts: PayoutFixtureOptions): Promise<string> {
  const requesterId =
    opts.requesterId ||
    (await insertUserFixture(
      `${FIXTURE_PREFIX}${RUN_MARKER}-requester-${Math.random().toString(36).slice(2, 8)}@example.test`
    ));
  const approverId =
    opts.approverId === undefined
      ? await insertAdminFixture(
          `${FIXTURE_PREFIX}${RUN_MARKER}-approver-${Math.random().toString(36).slice(2, 8)}@example.test`
        )
      : opts.approverId;

  const res = await pool!.query(
    `INSERT INTO provider.payouts (provider_id, amount, payout_reference, status, requested_by, approved_by)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id`,
    [
      opts.providerId,
      opts.amount ?? 500,
      opts.payoutReference,
      opts.status ?? 'approved',
      requesterId,
      approverId,
    ]
  );
  return String(res.rows[0].id);
}

/** Skip the test when no database is reachable. */
async function dbContext(t: any) {
  if (!dbReady || !pool) {
    t.skip('no PostgreSQL reachable - skipping the database-backed regression test');
    return null;
  }
  return { pool: pool! };
}

/** The injected dependencies of the payout webhook processor. */
function webhookDeps() {
  const journalCalls: any[] = [];
  const notifications: any[] = [];
  const downtimes: any[] = [];
  return {
    journalCalls,
    notifications,
    downtimes,
    deps: {
      db: pool!,
      postJournal: async (params: any) => { journalCalls.push(params); },
      notifyAdmin: (title: string, message: string, type: string, metadata?: any) => {
        notifications.push({ title, message, type, metadata });
      },
      setPayoutDowntime: (active: boolean, detail: string | null) => {
        downtimes.push({ active, detail });
      },
    },
  };
}

before(async () => {
  pool = new Pool({ connectionString: DB_URL, max: 5 });
  try {
    await pool.query('SELECT 1');
    dbReady = true;
  } catch {
    dbReady = false;
    return;
  }
  await cleanupFixtures();
});

after(async () => {
  try {
    if (pool) {
      await cleanupFixtures();
      await pool.end();
    }
  } catch {
    /* the database may already be gone */
  } finally {
    // The service pool is a different one; it has to be closed as well or the
    // test process never exits.
    try {
      await getDb().end();
    } catch {
      /* never used */
    }
  }
});

// ── H1: the webhook secret guard ──────────────────────────────────────────

test('H1: a missing webhook secret fails closed instead of skipping the check', () => {
  const resolution = resolveWebhookSecret({}, ['RAZORPAY_WEBHOOK_SECRET']);
  assert.equal(resolution.ok, false);
  assert.equal(resolution.secret, null);
  assert.equal(resolution.rejection, 'MISSING');
  assert.ok(
    describeWebhookSecretFailure(resolution).includes('RAZORPAY_WEBHOOK_SECRET'),
    'the failure message has to name the variable that was checked'
  );
});

test('H1: a <placeholder> webhook secret is rejected and never falls through', () => {
  const resolution = resolveWebhookSecret(
    { RAZORPAY_PAYOUT_WEBHOOK_SECRET: '<your-razorpay-webhook-secret>' },
    ['RAZORPAY_PAYOUT_WEBHOOK_SECRET', 'RAZORPAY_WEBHOOK_SECRET']
  );
  assert.equal(resolution.ok, false, 'a committed placeholder must not be accepted');
  assert.equal(resolution.secret, null);
  assert.equal(resolution.rejection, 'PLACEHOLDER');
  assert.equal(resolution.source, 'RAZORPAY_PAYOUT_WEBHOOK_SECRET');
  assert.deepEqual(resolution.consulted, ['RAZORPAY_PAYOUT_WEBHOOK_SECRET']);
  assert.ok(describeWebhookSecretFailure(resolution).includes('<placeholder>'));
});

test('H1: an unset webhook secret falls through to the next candidate', () => {
  const resolution = resolveWebhookSecret(
    { RAZORPAY_WEBHOOK_SECRET: 'the-real-secret' },
    ['RAZORPAY_PAYOUT_WEBHOOK_SECRET', 'RAZORPAY_WEBHOOK_SECRET']
  );
  assert.equal(resolution.ok, true);
  assert.equal(resolution.secret, 'the-real-secret');
  assert.equal(resolution.source, 'RAZORPAY_WEBHOOK_SECRET');
  assert.deepEqual(resolution.consulted, ['RAZORPAY_PAYOUT_WEBHOOK_SECRET', 'RAZORPAY_WEBHOOK_SECRET']);
});

test('H1: an empty or blank webhook secret counts as unset', () => {
  assert.equal(resolveWebhookSecret({ A: '' }, ['A', 'B']).ok, false);
  assert.equal(resolveWebhookSecret({ A: '   ' }, ['A', 'B']).ok, false);
  assert.equal(resolveWebhookSecret({ A: '   ', B: 'secret' }, ['A', 'B']).secret, 'secret');
});

test('H1: the placeholder helpers agree with the resolver', () => {
  assert.equal(isPlaceholderSecret('<secret>'), true);
  assert.equal(isPlaceholderSecret('  <secret>'), true);
  assert.equal(isPlaceholderSecret('secret'), false);
  assert.equal(isPlaceholderSecret(undefined), false);

  assert.equal(isUsableWebhookSecret('secret'), true);
  assert.equal(isUsableWebhookSecret('<secret>'), false);
  assert.equal(isUsableWebhookSecret(''), false);
  assert.equal(isUsableWebhookSecret(undefined), false);
});

/** The six webhook endpoints that verify a Razorpay signature. */
const WEBHOOK_ENDPOINTS: Array<[string, string]> = [
  ['provider-service', 'src/controllers/payoutWebhookController.ts'],
  ['provider-service', 'src/controllers/provider/webhookController.ts'],
  ['provider-service', 'src/controllers/provider/fundAccountValidationController.ts'],
  ['payment-service', 'src/controllers/paymentController.ts'],
  ['payment-service', 'src/controllers/razorpayQrController.ts'],
  ['refund-service', 'src/controllers/webhookController.ts'],
];

test('H1: every webhook endpoint uses the shared resolver and never the API key secret', () => {
  for (const [service, file] of WEBHOOK_ENDPOINTS) {
    const source = fs.readFileSync(path.resolve(__dirname, '..', '..', service, file), 'utf8');
    const label = `${service}/${file}`;

    assert.ok(
      source.includes('resolveWebhookSecret'),
      `${label} must resolve its webhook secret through the shared helper`
    );

    const calls = [...source.matchAll(/resolveWebhookSecret\(\s*process\.env\s*,\s*\[([\s\S]*?)\]/g)];
    assert.ok(calls.length > 0, `${label} must resolve a webhook secret`);

    for (const call of calls) {
      const names = call[1]
        .split(',')
        .map((name) => name.trim().replace(/^['"`]|['"`]$/g, ''))
        .filter(Boolean);
      for (const name of names) {
        assert.notEqual(
          name,
          'RAZORPAY_KEY_SECRET',
          `${label} must never use the Razorpay API key secret as a webhook secret`
        );
        assert.ok(
          name.includes('WEBHOOK_SECRET'),
          `${label} may only use a webhook secret variable, found ${name}`
        );
      }
    }
  }
});

// ── C5: a configuration error is not a bank failure ───────────────────────

test('C5: a configuration error is classified apart from a bank failure', () => {
  const config = classifyFailure('BAD_REQUEST_ERROR', 'account_number is invalid');
  assert.equal(config.failureClass, 'config');
  assert.equal(config.bankFailure, false, "our own configuration must never reject the partner's bank");
  assert.equal(config.isRetryable, false);

  const configError = classifyFailure('CONFIG_ERROR', 'RAZORPAYX_PAYOUT_ACCOUNT_NUMBER is not configured');
  assert.equal(configError.failureClass, 'config');
  assert.equal(configError.bankFailure, false);

  for (const code of RAZORPAYX_BANK_FAILURE_CODES) {
    const bank = classifyFailure(code, 'the beneficiary account is not usable');
    assert.equal(bank.failureClass, 'bank', `${code} is a bank failure`);
    assert.equal(bank.bankFailure, true, `${code} may reject the bank details`);
    assert.equal(bank.isRetryable, false);
  }

  const transient = classifyFailure(undefined, 'Gateway timeout', 502);
  assert.equal(transient.failureClass, 'transient');
  assert.equal(transient.bankFailure, false);
  assert.equal(transient.isRetryable, true);
});

test('C5: a configuration error never rejects the partner bank details', async (t) => {
  const ctx = await dbContext(t);
  if (!ctx) return;

  const providerId = await insertProviderFixture({ bankStatus: 'verified' });
  const payoutId = `${FIXTURE_PREFIX}${RUN_MARKER}-payout-config`;
  const settlementId = await insertSettlementFixture({
    providerId,
    status: 'processing',
    payoutReferenceId: payoutId,
  });

  const ctxDeps = webhookDeps();
  const outcome = await processRazorpayPayoutWebhookEvent(ctxDeps.deps, {
    eventId: `${FIXTURE_PREFIX}${RUN_MARKER}-evt-config`,
    payload: payoutEvent('payout.failed', {
      id: payoutId,
      status: 'failed',
      failure_reason: 'BAD_REQUEST_ERROR',
      failure_description: 'account_number is invalid',
    }),
  });

  assert.equal(outcome.status, 'ACK_SUCCESS');
  assert.equal(outcome.settlement_status, 'held_by_admin', 'a configuration error has to be looked at');

  const bank = await pool!.query(
    `SELECT status FROM provider.provider_bank_details WHERE provider_id = $1`,
    [providerId]
  );
  assert.equal(
    bank.rows[0].status,
    'verified',
    'a configuration error must not lock the partner out over a problem we have to fix'
  );

  const settlement = await readSettlement(settlementId);
  assert.equal(settlement.status, 'held_by_admin');
});

test('C5: a bank-specific failure does reject the bank details', async (t) => {
  const ctx = await dbContext(t);
  if (!ctx) return;

  const providerId = await insertProviderFixture({ bankStatus: 'verified' });
  const payoutId = `${FIXTURE_PREFIX}${RUN_MARKER}-payout-bank`;
  await insertSettlementFixture({ providerId, status: 'processing', payoutReferenceId: payoutId });

  const ctxDeps = webhookDeps();
  const outcome = await processRazorpayPayoutWebhookEvent(ctxDeps.deps, {
    eventId: `${FIXTURE_PREFIX}${RUN_MARKER}-evt-bank`,
    payload: payoutEvent('payout.failed', {
      id: payoutId,
      status: 'failed',
      failure_reason: 'INVALID_ACCOUNT',
      failure_description: 'the beneficiary account number is not valid',
    }),
  });

  assert.equal(outcome.status, 'ACK_SUCCESS');

  const bank = await pool!.query(
    `SELECT status FROM provider.provider_bank_details WHERE provider_id = $1`,
    [providerId]
  );
  assert.equal(bank.rows[0].status, 'rejected', 'a bank failure must reject the bank details');
});

// ── C6: every terminal failure refunds the wallet ─────────────────────────

test('C6: every terminal failure refunds the wallet, whatever came before', () => {
  for (const status of PAYOUT_TERMINAL_FAILURE_STATUSES) {
    assert.equal(requiresWalletRefund(status), true, `${status} must refund the wallet`);
  }
  for (const status of ['pending', 'approved', 'processing', 'completed']) {
    assert.equal(requiresWalletRefund(status), false, `${status} must not refund the wallet`);
  }

  // The state machine and the refund list must agree: a status the machine
  // can reach as a target and that ends the payout has to refund.
  for (const targets of Object.values(PAYOUT_VALID_TRANSITIONS as Record<string, string[]>)) {
    for (const target of targets) {
      if (['failed', 'rejected', 'reversed'].includes(target)) {
        assert.equal(
          requiresWalletRefund(target),
          true,
          `${target} is reachable and must refund the wallet`
        );
      }
    }
  }

  // The transition that used to keep the partner's money: a payout rejected
  // straight from 'approved'.
  assert.ok(PAYOUT_VALID_TRANSITIONS.approved.includes('rejected'));
  assert.equal(requiresWalletRefund('rejected'), true);
});

test('C6: the refund decision depends on the target status alone', () => {
  const source = fs.readFileSync(
    path.resolve(__dirname, '..', 'src', 'controllers', 'payoutController.ts'),
    'utf8'
  );
  assert.ok(
    /if \(requiresWalletRefund\(nextStatus\)\)/.test(source),
    'the wallet refund must be decided by the target status alone'
  );
  const start = source.indexOf('export function requiresWalletRefund');
  assert.ok(start > 0, 'requiresWalletRefund must be exported');
  const body = source.slice(start, source.indexOf('\n}', start));
  assert.ok(
    !/previous|fromStatus|oldStatus/.test(body),
    'the refund must not depend on the status the payout came from'
  );
});

test('C6: a payout rejected straight from approved gives the wallet money back', async (t) => {
  const ctx = await dbContext(t);
  if (!ctx) return;

  const providerId = await insertProviderFixture({ walletBalance: 500 });
  const payoutRef = `${FIXTURE_PREFIX}${RUN_MARKER}-payref`;
  // `chk_payout_approval_needs_requester` requires a requester and a
  // different approver once a payout leaves 'pending', and both are foreign
  // keys: the requester lives in auth.users, the approver in auth.admins.
  const approverId = await insertAdminFixture(
    `${FIXTURE_PREFIX}${RUN_MARKER}-approver-reject@example.test`
  );
  const payoutId = await insertPayoutFixture({
    providerId,
    amount: 500,
    status: 'approved',
    payoutReference: payoutRef,
    approverId,
  });

  // The wallet was debited when the payout was requested.
  const { recordWalletChangeAndAudit } = require('../src/services/walletLedgerService');
  await recordWalletChangeAndAudit({
    providerId,
    amount: 500,
    type: 'debit',
    action: 'Wallet Withdrawal',
    referenceType: 'payout',
    referenceId: payoutRef,
    source: 'PROVIDER_APP',
    actorType: 'provider',
    reason: 'Withdrawal of wallet balance to bank account',
  });

  const walletAfterDebit = await pool!.query(
    `SELECT balance FROM provider.wallets WHERE provider_id = $1`,
    [providerId]
  );
  assert.equal(Number(walletAfterDebit.rows[0].balance), 0);

  let statusCode = 0;
  const res: any = {
    status(code: number) { statusCode = code; return res; },
    json() { return res; },
  };
  await updatePayoutStatus(
    { params: { id: payoutId }, body: { status: 'rejected' }, user: { _id: 'admin-1' } } as any,
    res
  );
  assert.equal(statusCode, 200);

  const refund = await pool!.query(
    `SELECT type, amount, status FROM provider.wallet_transactions
     WHERE reference_type = 'payout_refund' AND reference_id = $1`,
    [payoutId]
  );
  assert.equal(refund.rowCount, 1, 'a rejected payout must give the wallet debit back');
  assert.equal(refund.rows[0].type, 'refund');
  assert.equal(Number(refund.rows[0].amount), 500);
  assert.equal(refund.rows[0].status, 'success');

  const walletAfterRefund = await pool!.query(
    `SELECT balance FROM provider.wallets WHERE provider_id = $1`,
    [providerId]
  );
  assert.equal(Number(walletAfterRefund.rows[0].balance), 500, 'the partner must get the money back');
});

test('C6: the administrator identity never blocks the wallet refund', async (t) => {
  const ctx = await dbContext(t);
  if (!ctx) return;

  const providerId = await insertProviderFixture({ walletBalance: 300 });
  const payoutRef = `${FIXTURE_PREFIX}${RUN_MARKER}-payref-stale-admin`;
  const firstApproverId = await insertAdminFixture(
    `${FIXTURE_PREFIX}${RUN_MARKER}-approver-first@example.test`
  );
  const payoutId = await insertPayoutFixture({
    providerId,
    amount: 300,
    status: 'approved',
    payoutReference: payoutRef,
    approverId: firstApproverId,
  });

  const { recordWalletChangeAndAudit } = require('../src/services/walletLedgerService');
  await recordWalletChangeAndAudit({
    providerId,
    amount: 300,
    type: 'debit',
    action: 'Wallet Withdrawal',
    referenceType: 'payout',
    referenceId: payoutRef,
    source: 'PROVIDER_APP',
    actorType: 'provider',
    reason: 'Withdrawal of wallet balance to bank account',
  });

  // An administrator whose identity no longer resolves - a legacy, non-uuid id
  // from an old token, or an administrator whose record was deleted. It must
  // not turn the rejection into an error, because the partner's money is
  // waiting for the refund.
  let statusCode = 0;
  const res: any = {
    status(code: number) { statusCode = code; return res; },
    json() { return res; },
  };
  await updatePayoutStatus(
    { params: { id: payoutId }, body: { status: 'rejected' }, user: { _id: 'legacy-admin-1' } } as any,
    res
  );
  assert.equal(statusCode, 200, 'an unresolvable identity must not fail the transition');

  const payout = await pool!.query(
    `SELECT status, approved_by FROM provider.payouts WHERE id = $1`,
    [payoutId]
  );
  assert.equal(payout.rows[0].status, 'rejected');
  assert.equal(
    payout.rows[0].approved_by,
    firstApproverId,
    'the administrator that approved the payout must stay on record'
  );

  const wallet = await pool!.query(
    `SELECT balance FROM provider.wallets WHERE provider_id = $1`,
    [providerId]
  );
  assert.equal(Number(wallet.rows[0].balance), 300, 'the partner must get the money back');
});

test('C6: a release still needs two different administrators', async (t) => {
  const ctx = await dbContext(t);
  if (!ctx) return;

  const providerId = await insertProviderFixture();
  const payoutRef = `${FIXTURE_PREFIX}${RUN_MARKER}-payref-two-person`;
  const approverId = await insertAdminFixture(
    `${FIXTURE_PREFIX}${RUN_MARKER}-admin-approver@example.test`
  );
  const releaserId = await insertAdminFixture(
    `${FIXTURE_PREFIX}${RUN_MARKER}-admin-releaser@example.test`
  );
  const payoutId = await insertPayoutFixture({
    providerId,
    amount: 100,
    status: 'approved',
    payoutReference: payoutRef,
    approverId,
  });

  const release = async (userId: string) => {
    let statusCode = 0;
    const res: any = {
      status(code: number) { statusCode = code; return res; },
      json() { return res; },
    };
    await updatePayoutStatus(
      { params: { id: payoutId }, body: { status: 'completed' }, user: { _id: userId } } as any,
      res
    );
    return statusCode;
  };

  assert.equal(await release(approverId), 400, 'the admin who approved may not release the payout');
  assert.equal(await release('legacy-admin-1'), 400, 'an unverifiable admin identity may not release the payout');
  assert.equal(await release(releaserId), 200, 'a different admin may release the payout');

  const payout = await pool!.query(
    `SELECT status, approved_by FROM provider.payouts WHERE id = $1`,
    [payoutId]
  );
  assert.equal(payout.rows[0].status, 'completed');
  assert.equal(payout.rows[0].approved_by, releaserId);
});

test('C6: an administrator can approve a pending payout and is recorded as the approver', async (t) => {
  const ctx = await dbContext(t);
  if (!ctx) return;

  const providerId = await insertProviderFixture();
  const payoutRef = `${FIXTURE_PREFIX}${RUN_MARKER}-payref-approve`;
  const approverId = await insertAdminFixture(
    `${FIXTURE_PREFIX}${RUN_MARKER}-admin-approve@example.test`
  );
  // A payout that nobody has approved yet.
  const payoutId = await insertPayoutFixture({
    providerId,
    amount: 250,
    status: 'pending',
    payoutReference: payoutRef,
    approverId: null,
  });

  let statusCode = 0;
  const res: any = {
    status(code: number) { statusCode = code; return res; },
    json() { return res; },
  };
  await updatePayoutStatus(
    { params: { id: payoutId }, body: { status: 'approved' }, user: { _id: approverId } } as any,
    res
  );
  assert.equal(statusCode, 200, 'an administrator must be able to approve a pending payout');

  const payout = await pool!.query(
    `SELECT status, approved_by FROM provider.payouts WHERE id = $1`,
    [payoutId]
  );
  assert.equal(payout.rows[0].status, 'approved');
  assert.equal(
    payout.rows[0].approved_by,
    approverId,
    'the administrator that approved the payout has to be recorded'
  );

  // The approver column has to point at the table the administrators really
  // live in. It used to point at auth.users, which migration 035 emptied of
  // administrators, and every approval then failed with a foreign key
  // violation - no payout could be approved, released or rejected at all.
  const fk = await pool!.query(
    `SELECT ns.nspname AS target_schema, rel.relname AS target_table
     FROM pg_constraint c
     JOIN pg_class rel ON rel.oid = c.confrelid
     JOIN pg_namespace ns ON ns.oid = rel.relnamespace
     WHERE c.conrelid = 'provider.payouts'::regclass
       AND c.conname = 'payouts_approved_by_fkey'`
  );
  assert.equal(fk.rowCount, 1, 'the approver foreign key must exist');
  assert.equal(fk.rows[0].target_schema, 'auth');
  assert.equal(
    fk.rows[0].target_table,
    'admins',
    'the approver foreign key must point at auth.admins, where the administrators live'
  );
});

// ── C4: the recovery of a reversed payout ─────────────────────────────────

test('C4: the payout webhook unwinds a reversal that arrives after the settlement was paid', async (t) => {
  const ctx = await dbContext(t);
  if (!ctx) return;

  const providerId = await insertProviderFixture();
  const payoutId = `${FIXTURE_PREFIX}${RUN_MARKER}-payout-reversed`;
  const settlementId = await insertSettlementFixture({
    providerId,
    status: 'paid',
    netPayable: 900,
    codOffset: 100,
    payoutReferenceId: payoutId,
    payoutUtr: 'UTR999999999',
  });

  const recoveries: any[] = [];
  const ctxDeps = webhookDeps();
  const outcome = await processRazorpayPayoutWebhookEvent(
    {
      ...ctxDeps.deps,
      recoverReversal: async (params: any) => { recoveries.push(params); },
    },
    {
      eventId: `${FIXTURE_PREFIX}${RUN_MARKER}-evt-reversed`,
      payload: payoutEvent('payout.reversed', {
        id: payoutId,
        status: 'reversed',
        failure_reason: 'ACCOUNT_CLOSED',
        failure_description: 'the beneficiary account was closed',
      }),
    }
  );

  assert.equal(outcome.status, 'ACK_SUCCESS');
  assert.equal(outcome.settlement_status, 'reversed');

  const settlement = await readSettlement(settlementId);
  assert.equal(settlement.status, 'reversed');
  assert.ok(
    (settlement.audit_trail || []).some((entry: any) => entry.action === 'PAYOUT_REVERSED_AFTER_PAID'),
    'the reversal has to be recorded in the audit trail'
  );

  assert.equal(recoveries.length, 1, 'the reversal must trigger the recovery');
  assert.equal(recoveries[0].settlementId, settlementId);
  assert.equal(recoveries[0].transferAmount, 800, 'only the transferred cash comes back');
  assert.equal(recoveries[0].codOffsetAmount, 100);

  // A repeated delivery must not apply the recovery a second time.
  const second = await processRazorpayPayoutWebhookEvent(
    {
      ...ctxDeps.deps,
      recoverReversal: async (params: any) => { recoveries.push(params); },
    },
    {
      eventId: `${FIXTURE_PREFIX}${RUN_MARKER}-evt-reversed-2`,
      payload: payoutEvent('payout.reversed', {
        id: payoutId,
        status: 'reversed',
        failure_reason: 'ACCOUNT_CLOSED',
      }),
    }
  );
  assert.equal(second.status, 'ACK_SUCCESS');
  assert.equal(second.settlement_status, 'unchanged');
  assert.equal(recoveries.length, 1, 'a repeated reversal must not recover twice');
});

test('C4: the reversal mirrors the books, gives the COD dues back and claws the wallet back', async (t) => {
  const ctx = await dbContext(t);
  if (!ctx) return;

  const providerId = await insertProviderFixture({ walletBalance: 1000, codDueBalance: 0 });

  // The COD due that was netted against the payout. It was settled outright
  // when the payout was prepared.
  const dueId = await insertSettlementFixture({
    providerId,
    paymentType: 'cod',
    status: 'cod_settled',
    codDueAmount: 0,
    netPayable: 0,
  });

  const settlementId = await insertSettlementFixture({
    providerId,
    status: 'paid',
    netPayable: 900,
    codOffset: 100,
    payoutReferenceId: `${FIXTURE_PREFIX}${RUN_MARKER}-payout-c4`,
    payoutUtr: 'UTR888888888',
    auditTrail: [
      {
        action: 'COD_DUES_NETTED_FROM_PAYOUT',
        performed_by: 'system',
        timestamp: new Date().toISOString(),
        notes: '₹100.00 of outstanding COD dues netted against this payout.',
        meta: { consumed: [{ id: dueId, due: 100, consumed: 100 }] },
      },
    ],
  });

  // The payout entry the books already carry.
  const client = await pool!.connect();
  try {
    await client.query('BEGIN');
    const posted = await postPayoutPaid({
      client,
      settlementId,
      providerId,
      paidAmount: 800,
      codOffset: 100,
      sourceService: 'provider-service',
    });
    await client.query('COMMIT');
    assert.equal(posted.posted, true);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  const result = await recoverReversedSettlement({
    settlementId,
    providerId,
    transferAmount: 800,
    codOffsetAmount: 100,
    reason: 'The bank reversed the transfer',
  });

  assert.equal(result.journalPosted, true);
  assert.equal(result.codOffsetRestored, 100);
  assert.equal(result.walletClawback, 'applied');
  assert.equal(result.clawbackAmount, 800);

  // 1. The books: a mirror entry that points back at the original.
  const entries = await pool!.query(
    `SELECT id, transaction_id, reverses_entry_id, reference_type
     FROM accounting.journal_entries
     WHERE settlement_id = $1 AND reference_type IN ('PAYOUT_PAID', 'PAYOUT_REVERSED')`,
    [settlementId]
  );
  const original = entries.rows.find((row: any) => row.reference_type === 'PAYOUT_PAID');
  const reversal = entries.rows.find((row: any) => row.reverses_entry_id);
  assert.ok(original, 'the original payout entry must exist');
  assert.ok(reversal, 'the reversal entry must exist');
  assert.equal(reversal.reverses_entry_id, original.id, 'the reversal must point at the original entry');

  const legsOf = async (entryId: string) => {
    const res = await pool!.query(
      `SELECT coa.code, SUM(jl.debit)::numeric AS debit, SUM(jl.credit)::numeric AS credit
       FROM accounting.journal_lines jl
       JOIN accounting.chart_of_accounts coa ON coa.id = jl.account_id
       WHERE jl.journal_entry_id = $1
       GROUP BY coa.code`,
      [entryId]
    );
    const map = new Map<string, { debit: number; credit: number }>();
    for (const row of res.rows) {
      map.set(String(row.code), { debit: Number(row.debit), credit: Number(row.credit) });
    }
    return map;
  };

  const originalLegs = await legsOf(original.id);
  const reversalLegs = await legsOf(reversal.id);
  assert.deepEqual(
    [...originalLegs.keys()].sort(),
    [...reversalLegs.keys()].sort(),
    'the reversal must mirror the accounts of the original entry'
  );
  for (const [code, legs] of originalLegs) {
    const mirrored = reversalLegs.get(code)!;
    assert.equal(mirrored.debit, legs.credit, `${code}: the debit of the reversal is the credit of the original`);
    assert.equal(mirrored.credit, legs.debit, `${code}: the credit of the reversal is the debit of the original`);
  }

  // 2. The COD dues are owed again.
  const provider = await pool!.query(
    `SELECT cod_due_balance FROM provider.providers WHERE id = $1`,
    [providerId]
  );
  assert.equal(Number(provider.rows[0].cod_due_balance), 100, 'the COD dues must be given back');

  const due = await readSettlement(dueId);
  assert.equal(Number(due.cod_due_amount), 100, 'the consumed due must be given back');
  assert.equal(due.status, 'cod_pending', 'a settled due must become consumable again');

  const settlement = await readSettlement(settlementId);
  assert.equal(Number(settlement.cod_offset_amount), 0, 'the offset marker must be cleared');

  // 3. The cash comes back out of the wallet.
  const clawback = await pool!.query(
    `SELECT type, amount, status FROM provider.wallet_transactions
     WHERE reference_type = 'SETTLEMENT_CLAWBACK' AND reference_id = $1`,
    [`payout_reversal:${settlementId}`]
  );
  assert.equal(clawback.rowCount, 1, 'the wallet must be clawed back exactly once');
  assert.equal(clawback.rows[0].type, 'deduction');
  assert.equal(Number(clawback.rows[0].amount), 800);
  assert.equal(clawback.rows[0].status, 'success');

  const wallet = await pool!.query(
    `SELECT balance FROM provider.wallets WHERE provider_id = $1`,
    [providerId]
  );
  assert.equal(Number(wallet.rows[0].balance), 200, 'the transferred cash is taken out of the wallet');

  // 4. A replay must not apply any of it a second time.
  const replay = await recoverReversedSettlement({
    settlementId,
    providerId,
    transferAmount: 800,
    codOffsetAmount: 100,
    reason: 'The bank reversed the transfer',
  });
  assert.equal(replay.journalPosted, false, 'the reversal must not be booked twice');
  assert.equal(replay.codOffsetRestored, 0, 'the COD dues must not be given back twice');
  assert.equal(replay.walletClawback, 'already_applied');

  const walletAfterReplay = await pool!.query(
    `SELECT balance FROM provider.wallets WHERE provider_id = $1`,
    [providerId]
  );
  assert.equal(Number(walletAfterReplay.rows[0].balance), 200);

  const providerAfterReplay = await pool!.query(
    `SELECT cod_due_balance FROM provider.providers WHERE id = $1`,
    [providerId]
  );
  assert.equal(Number(providerAfterReplay.rows[0].cod_due_balance), 100);

  const entriesAfterReplay = await pool!.query(
    `SELECT id FROM accounting.journal_entries
     WHERE settlement_id = $1 AND reference_type = 'PAYOUT_REVERSED'`,
    [settlementId]
  );
  assert.equal(entriesAfterReplay.rowCount, 1, 'only one reversal entry may exist');
});

test('C4: re-opening a reversed settlement gives the clawback back and cancels the queued retry', async (t) => {
  const ctx = await dbContext(t);
  if (!ctx) return;

  const providerId = await insertProviderFixture({ walletBalance: 1000, codDueBalance: 0 });
  const settlementId = await insertSettlementFixture({
    providerId,
    status: 'paid',
    netPayable: 800,
    payoutReferenceId: `${FIXTURE_PREFIX}${RUN_MARKER}-payout-reopen`,
  });

  // A queued clawback retry that must not fire after the settlement is paid
  // again.
  await pool!.query(
    `INSERT INTO provider.wallet_outbox (event_id, provider_id, event_type, payload, status)
     VALUES ($1, $2, 'SETTLEMENT_CLAWBACK_RETRY', $3::jsonb, 'PENDING')`,
    [
      `payout_reversal_clawback:${settlementId}`,
      providerId,
      JSON.stringify({
        providerId,
        amount: 800,
        referenceType: 'SETTLEMENT_CLAWBACK',
        referenceId: `payout_reversal:${settlementId}`,
        settlementId,
      }),
    ]
  );

  await recoverReversedSettlement({
    settlementId,
    providerId,
    transferAmount: 800,
    codOffsetAmount: 0,
    reason: 'The bank reversed the transfer',
  });

  const walletAfterClawback = await pool!.query(
    `SELECT balance FROM provider.wallets WHERE provider_id = $1`,
    [providerId]
  );
  assert.equal(Number(walletAfterClawback.rows[0].balance), 200);

  const restore = await restoreReversedSettlementClawback({ settlementId, providerId });
  assert.equal(restore.compensated, true);
  assert.equal(restore.amount, 800);
  assert.equal(restore.retryCancelled, 1, 'the queued clawback retry must be cancelled');

  const walletAfterRestore = await pool!.query(
    `SELECT balance FROM provider.wallets WHERE provider_id = $1`,
    [providerId]
  );
  assert.equal(Number(walletAfterRestore.rows[0].balance), 1000, 'the partner is paid again, so the money goes back');

  const outbox = await pool!.query(
    `SELECT status FROM provider.wallet_outbox WHERE event_id = $1`,
    [`payout_reversal_clawback:${settlementId}`]
  );
  assert.equal(outbox.rows[0].status, 'PUBLISHED', 'a cancelled retry must not run any more');
});

test('C4: the consumed COD breakdown and the reversal counter come from the audit trail', () => {
  const consumed = readConsumedDues([
    {
      action: 'COD_DUES_NETTED_FROM_PAYOUT',
      meta: { consumed: [{ id: 'due-1', due: 100, consumed: 100 }, { id: 'due-2', due: 50, consumed: 25 }] },
    },
  ]);
  assert.equal(consumed.length, 2);
  assert.equal(consumed[0].id, 'due-1');
  assert.equal(consumed[0].consumed, 100);
  assert.equal(consumed[1].consumed, 25);

  assert.deepEqual(readConsumedDues([{ action: 'SOMETHING_ELSE' }]), []);
  assert.deepEqual(readConsumedDues(null), []);
  assert.deepEqual(readConsumedDues('not an array'), []);

  const trail = [
    { action: 'PAYOUT_REVERSED_AFTER_PAID' },
    { action: 'PAYOUT_REVERSED_AFTER_PAID' },
    { action: 'PAYOUT_PROCESSED_WEBHOOK' },
  ];
  assert.equal(countSettlementReversals(trail), 2);
  assert.equal(countSettlementReversals([]), 0);
  assert.equal(countSettlementReversals(null), 0);
});

// ── H4: a timed-out payout keeps its handle on the transfer ───────────────

test('H4: the request reference is sanitised for RazorpayX', () => {
  assert.equal(normalizePayoutReference('BOOK-123'), 'BOOK-123');
  assert.equal(normalizePayoutReference('BOOK/123#4'), 'BOOK1234');
  assert.equal(normalizePayoutReference('  spaced  '), 'spaced');
  assert.equal(normalizePayoutReference(null), '');
  assert.equal(normalizePayoutReference(undefined), '');
  assert.equal(normalizePayoutReference('x'.repeat(60)).length, 40, 'RazorpayX accepts 40 characters');
});

test('H4: a timed-out payout keeps its request reference and its idempotency key', async (t) => {
  const ctx = await dbContext(t);
  if (!ctx) return;

  const providerId = await insertProviderFixture();
  const settlementId = await insertSettlementFixture({
    providerId,
    status: 'ready_for_payout',
    netPayable: 900,
  });

  const service = razorpayXService as any;
  const originalCreatePayout = service.createPayout;
  service.createPayout = async () => {
    const error: any = new Error('timeout of 30000ms exceeded');
    error.code = 'ECONNABORTED';
    throw error;
  };

  try {
    const result = await processSingleSettlementPayout(settlementId);
    assert.equal(result, false);
  } finally {
    service.createPayout = originalCreatePayout;
  }

  const attempts = await pool!.query(
    `SELECT status, error_message, gateway_response
     FROM provider.settlement_payout_attempts
     WHERE settlement_id = $1 ORDER BY attempt_number DESC LIMIT 1`,
    [settlementId]
  );
  assert.equal(attempts.rowCount, 1);
  const attempt = attempts.rows[0];
  assert.equal(attempt.status, 'unknown', 'a timeout is an unknown outcome, not a failure');
  assert.ok(attempt.gateway_response?.reference_id, 'the request reference must be kept on the attempt');
  assert.equal(
    attempt.gateway_response?.idempotency_key,
    `bharatclap:settlement:${settlementId}`,
    'the idempotency key must survive the failure'
  );

  const settlement = await readSettlement(settlementId);
  assert.equal(
    settlement.payout_reference_id,
    null,
    'our own request reference must never overwrite the gateway payout id'
  );
  assert.equal(settlement.status, 'processing');

  const reference = await readAttemptReference(pool!, settlementId);
  assert.equal(reference, attempt.gateway_response.reference_id);
});

test('H4: a stuck payout with an unknown outcome is held for an admin, never released', async (t) => {
  const ctx = await dbContext(t);
  if (!ctx) return;

  const providerId = await insertProviderFixture();
  const settlementId = await insertSettlementFixture({
    providerId,
    status: 'processing',
    netPayable: 900,
    isLocked: true,
    updatedAt: new Date(Date.now() - 10 * 60 * 1000),
  });

  await pool!.query(
    `INSERT INTO provider.settlement_payout_attempts (
       settlement_id, attempt_number, status, gateway_response
     ) VALUES ($1, 1, 'unknown', $2::jsonb)`,
    [
      settlementId,
      JSON.stringify({
        outcome: 'unknown',
        reference_id: `${FIXTURE_PREFIX}${RUN_MARKER}-ref`,
        idempotency_key: `bharatclap:settlement:${settlementId}`,
        amount: 900,
      }),
    ]
  );

  await reconcileStuckPayouts();

  const settlement = await readSettlement(settlementId);
  assert.notEqual(
    settlement.status,
    'ready_for_payout',
    'a payout whose outcome is unknown must never go back into the payout queue'
  );
  assert.equal(settlement.status, 'held_by_admin');
  assert.ok(
    (settlement.audit_trail || []).some((entry: any) => entry.action === 'PAYOUT_OUTCOME_UNKNOWN_HELD'),
    'the unknown outcome has to be recorded'
  );
});

test('H4: a crash orphan without an unknown attempt is released back into the queue', async (t) => {
  const ctx = await dbContext(t);
  if (!ctx) return;

  const providerId = await insertProviderFixture();
  const settlementId = await insertSettlementFixture({
    providerId,
    status: 'processing',
    netPayable: 900,
    isLocked: true,
    updatedAt: new Date(Date.now() - 10 * 60 * 1000),
  });

  await reconcileStuckPayouts();

  const settlement = await readSettlement(settlementId);
  assert.equal(
    settlement.status,
    'ready_for_payout',
    'a lock without a payout and without an unknown attempt may be released'
  );
  assert.equal(settlement.is_locked, false);
});

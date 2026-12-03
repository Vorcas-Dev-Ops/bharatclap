import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { Pool } from 'pg';
import { processRazorpayPayoutWebhookEvent } from '../src/services/payoutWebhookProcessor';
import { applyGatewayPayoutResult } from '../src/services/batchSettlementProcessor';
import {
  SETTLEMENT_PAYOUT_FINAL_STATUSES,
  SETTLEMENT_PAYOUT_SETTLED_STATUSES,
  SETTLEMENT_PAYOUT_UNSETTLED_STATUSES,
  isSettlementPayoutFinal,
  isSettlementPayoutSettled,
} from '../src/services/settlementPayoutGuards';

/**
 * RazorpayX payout readiness — Phase 1 regression tests.
 *
 * Covers the four Phase 1 findings:
 *
 *   C1  the settlement status constraint accepts the refund statuses the code
 *       writes (migration 095)
 *   C2  a payout event is never acknowledged before it has been applied, and a
 *       duplicate event changes nothing
 *   C3  a settled settlement is never downgraded by a weaker late write, and a
 *       UTR is never fabricated
 *   H2  (covered by the docker-compose change, asserted statically below)
 *
 * The database-backed tests run against a disposable PostgreSQL database. Point
 * TEST_DATABASE_URL at one; otherwise PG_URI, otherwise the local default.
 * When no database is reachable the tests skip instead of failing, so the suite
 * still runs on a machine without Postgres.
 *
 * No Razorpay credentials are used and no payout is ever sent: the gateway
 * side is injected (a journal poster, a notifier) and the processor's write
 * is exercised through `applyGatewayPayoutResult`.
 */

const DB_URL =
  process.env.TEST_DATABASE_URL ||
  process.env.PG_URI ||
  'postgresql://postgres:postgres@localhost:5432/bharatclap_migration_test';

/** Every fixture row and webhook event carries this prefix so cleanup is exact. */
const FIXTURE_PREFIX = 'TEST-RAZORPAYX-';

/**
 * A per-run marker inside the fixture prefix. A test process that is killed
 * never reaches the `after` hook, so its rows survive; the run marker keeps
 * the ids of this run unique so a leftover row can never be mistaken for an
 * event this run already applied.
 */
const RUN_MARKER = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

let pool: Pool | null = null;
let dbReady = false;
const fixtureSettlementIds: string[] = [];

const payoutEvent = (event: string, entity: Record<string, any>) => ({
  event,
  payload: { payout: { entity } },
});

/**
 * Insert a settlement without building the provider and booking graph around
 * it: the fixture connection disables FK triggers for the insert only.
 */
async function insertFixture(overrides: {
  status?: string;
  payoutReferenceId?: string | null;
  netPayable?: number;
  codOffset?: number;
} = {}): Promise<string> {
  const client = await pool!.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL session_replication_role = replica');
    const inserted = await client.query(
      `INSERT INTO provider.provider_settlements (
         provider_id, booking_id, booking_display_id, payment_type,
         gross_amount, commission_percentage, commission_amount, gst_on_commission,
         net_payable_amount, cod_offset_amount, status, payout_reference_id
       ) VALUES (
         gen_random_uuid(), gen_random_uuid(), $1, 'online',
         1000, 10, 100, 18, $2, $3, $4, $5
       ) RETURNING id`,
      [
        `${FIXTURE_PREFIX}${RUN_MARKER}-${Math.random().toString(36).slice(2, 8)}`,
        overrides.netPayable ?? 882,
        overrides.codOffset ?? 0,
        overrides.status ?? 'processing',
        overrides.payoutReferenceId ?? null,
      ]
    );
    await client.query('COMMIT');
    const id = String(inserted.rows[0].id);
    fixtureSettlementIds.push(id);
    return id;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function readSettlement(id: string) {
  const res = await pool!.query(
    `SELECT id, status, payout_utr, payout_reference_id, payout_completed_at
     FROM provider.provider_settlements WHERE id = $1`,
    [id]
  );
  return res.rows[0];
}

/**
 * A pool whose transactions fail on a matching statement. Used to simulate a
 * failure in the middle of the webhook transaction, after the de-duplication
 * row has been written.
 *
 * `pg` calls `client.query(text, values, callback)`, so the replacement has to
 * keep the callback contract: dropping it would leave the pool waiting for a
 * callback that never arrives. The original method is restored when the client
 * is released, so the injection cannot leak into the next statement.
 */
function dbFailingOn(pattern: RegExp) {
  const issued: string[] = [];
  return {
    issued,
    db: {
      async connect() {
        const client = await pool!.connect();
        const originalQuery = client.query.bind(client);
        const originalRelease = client.release.bind(client);

        (client as any).query = (sql: string, params?: any, callback?: any) => {
          issued.push(sql);
          if (pattern.test(sql)) {
            const failure = new Error('injected failure');
            if (typeof callback === 'function') {
              callback(failure);
              return undefined;
            }
            return Promise.reject(failure);
          }
          return originalQuery(sql, params, callback);
        };

        (client as any).release = (err?: any) => {
          (client as any).query = originalQuery;
          (client as any).release = originalRelease;
          return originalRelease(err);
        };

        return client;
      },
    } as any,
  };
}

/**
 * Build the injected dependencies and skip the test when no database is
 * reachable.
 */
async function webhookContext(t: any) {
  if (!dbReady || !pool) {
    t.skip('no PostgreSQL reachable - skipping the database-backed regression test');
    return null;
  }
  const journalCalls: any[] = [];
  const notifications: any[] = [];
  const downtimes: any[] = [];
  return {
    journalCalls,
    notifications,
    downtimes,
    deps: {
      db: pool,
      postJournal: async (params: any) => {
        journalCalls.push(params);
      },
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

  // Remove the leftovers of an earlier interrupted run. A killed test process
  // never reaches the `after` hook, and a stale de-duplication row would make
  // this run believe the event was already applied.
  await pool.query(
    `DELETE FROM provider.settlement_payout_attempts
     WHERE settlement_id IN (
       SELECT id FROM provider.provider_settlements WHERE booking_display_id LIKE $1
     )`,
    [`${FIXTURE_PREFIX}%`]
  );
  await pool.query(
    `DELETE FROM provider.provider_settlements WHERE booking_display_id LIKE $1`,
    [`${FIXTURE_PREFIX}%`]
  );
  await pool.query(
    `DELETE FROM provider.razorpay_payout_webhooks WHERE event_id LIKE $1`,
    [`${FIXTURE_PREFIX}%`]
  );
});

after(async () => {
  if (!pool) return;
  try {
    await pool.query(
      `DELETE FROM provider.settlement_payout_attempts WHERE settlement_id = ANY($1::uuid[])`,
      [fixtureSettlementIds]
    );
    await pool.query(
      `DELETE FROM provider.provider_settlements WHERE id = ANY($1::uuid[])`,
      [fixtureSettlementIds]
    );
    await pool.query(
      `DELETE FROM provider.razorpay_payout_webhooks WHERE event_id LIKE $1`,
      [`${FIXTURE_PREFIX}%`]
    );
  } finally {
    await pool.end();
  }
});

// ── The shared status vocabulary (always runs) ──────────────────────────────

test('the status vocabulary keeps the settled and the final statuses apart', () => {
  assert.deepEqual([...SETTLEMENT_PAYOUT_FINAL_STATUSES].sort(), ['cancelled', 'refunded', 'reversed']);
  assert.deepEqual([...SETTLEMENT_PAYOUT_SETTLED_STATUSES].sort(), ['cancelled', 'paid', 'refunded', 'reversed']);
  assert.deepEqual([...SETTLEMENT_PAYOUT_UNSETTLED_STATUSES].sort(), ['cancelled', 'paid', 'refunded', 'reversed']);

  assert.equal(isSettlementPayoutFinal('reversed'), true);
  assert.equal(isSettlementPayoutFinal('paid'), false);
  assert.equal(isSettlementPayoutSettled('paid'), true);
  assert.equal(isSettlementPayoutSettled('processing'), false);
  assert.equal(isSettlementPayoutSettled(null), false);
});

// ── C1: the constraint accepts the statuses the code writes ────────────────

test('C1: the settlement status constraint accepts the refund statuses the code writes', async (t) => {
  const ctx = await webhookContext(t);
  if (!ctx) return;

  const refundPendingId = await insertFixture({ status: 'refund_pending' });
  const refundedId = await insertFixture({ status: 'refunded' });

  assert.equal((await readSettlement(refundPendingId)).status, 'refund_pending');
  assert.equal((await readSettlement(refundedId)).status, 'refunded');

  const def = await pool!.query(
    `SELECT pg_get_constraintdef(oid) AS def
     FROM pg_constraint WHERE conname = 'provider_settlements_status_check'`
  );
  assert.equal(def.rowCount, 1, 'the status constraint must exist');
  assert.ok(def.rows[0].def.includes('refund_pending'), 'refund_pending must be an allowed status');
  assert.ok(def.rows[0].def.includes('refunded'), 'refunded must be an allowed status');
});

// ── C2: acknowledgement only after a successful application ────────────────

test('C2: a duplicate payout event is acknowledged and settles the settlement only once', async (t) => {
  const ctx = await webhookContext(t);
  if (!ctx) return;

  const payoutId = `${FIXTURE_PREFIX}${RUN_MARKER}-payout-dup`;
  const settlementId = await insertFixture({ status: 'processing', payoutReferenceId: payoutId });
  const eventId = `${FIXTURE_PREFIX}${RUN_MARKER}-evt-dup`;
  const event = payoutEvent('payout.processed', {
    id: payoutId,
    status: 'processed',
    utr: 'UTR111111111',
  });

  const first = await processRazorpayPayoutWebhookEvent(ctx.deps, { eventId, payload: event });
  assert.equal(first.status, 'ACK_SUCCESS');

  const second = await processRazorpayPayoutWebhookEvent(ctx.deps, { eventId, payload: event });
  assert.equal(second.status, 'ACK_DUPLICATE', 'a repeated event id must not be applied twice');

  const row = await readSettlement(settlementId);
  assert.equal(row.status, 'paid');
  assert.equal(row.payout_utr, 'UTR111111111');
  assert.equal(ctx.journalCalls.length, 1, 'the payout journal entry must be posted once');

  const stored = await pool!.query(
    `SELECT processed FROM provider.razorpay_payout_webhooks WHERE event_id = $1`,
    [eventId]
  );
  assert.equal(stored.rowCount, 1);
  assert.equal(stored.rows[0].processed, true);
});

test('C2: a failure while applying the event leaves no acknowledgement behind', async (t) => {
  const ctx = await webhookContext(t);
  if (!ctx) return;

  const payoutId = `${FIXTURE_PREFIX}${RUN_MARKER}-payout-rollback`;
  const settlementId = await insertFixture({ status: 'processing', payoutReferenceId: payoutId });
  const eventId = `${FIXTURE_PREFIX}${RUN_MARKER}-evt-rollback`;
  const event = payoutEvent('payout.processed', {
    id: payoutId,
    status: 'processed',
    utr: 'UTR222222222',
  });

  const failing = dbFailingOn(/UPDATE provider\.provider_settlements/);
  await assert.rejects(
    processRazorpayPayoutWebhookEvent({ ...ctx.deps, db: failing.db }, { eventId, payload: event }),
    /injected failure/
  );

  const row = await readSettlement(settlementId);
  assert.equal(row.status, 'processing', 'a failed event must not change the settlement');
  assert.equal(row.payout_utr, null);

  const leftover = await pool!.query(
    `SELECT id FROM provider.razorpay_payout_webhooks WHERE event_id = $1`,
    [eventId]
  );
  assert.equal(
    leftover.rowCount,
    0,
    'a failed event must not leave an acknowledgement behind, or the retry is swallowed'
  );

  const retry = await processRazorpayPayoutWebhookEvent(ctx.deps, { eventId, payload: event });
  assert.equal(retry.status, 'ACK_SUCCESS', 'the retry must be applied, not acknowledged as a duplicate');

  const after = await readSettlement(settlementId);
  assert.equal(after.status, 'paid');
  assert.equal(after.payout_utr, 'UTR222222222');
});

test('C2: two concurrent deliveries of the same event apply it exactly once', async (t) => {
  const ctx = await webhookContext(t);
  if (!ctx) return;

  const payoutId = `${FIXTURE_PREFIX}${RUN_MARKER}-payout-concurrent`;
  const settlementId = await insertFixture({ status: 'processing', payoutReferenceId: payoutId });
  const eventId = `${FIXTURE_PREFIX}${RUN_MARKER}-evt-concurrent`;
  const event = payoutEvent('payout.processed', {
    id: payoutId,
    status: 'processed',
    utr: 'UTR333333333',
  });

  const outcomes = await Promise.all([
    processRazorpayPayoutWebhookEvent(ctx.deps, { eventId, payload: event }),
    processRazorpayPayoutWebhookEvent(ctx.deps, { eventId, payload: event }),
  ]);

  const statuses = outcomes.map(o => o.status).sort();
  assert.deepEqual(statuses, ['ACK_DUPLICATE', 'ACK_SUCCESS']);

  const row = await readSettlement(settlementId);
  assert.equal(row.status, 'paid');
  assert.equal(row.payout_utr, 'UTR333333333');
  assert.equal(ctx.journalCalls.length, 1, 'only one worker may post the payout journal entry');
});

// ── C3: a settled settlement is never downgraded ───────────────────────────

test('C3: a late processor answer does not overwrite a settled settlement or its UTR', async (t) => {
  const ctx = await webhookContext(t);
  if (!ctx) return;

  const payoutId = `${FIXTURE_PREFIX}${RUN_MARKER}-payout-race`;
  const settlementId = await insertFixture({ status: 'processing', payoutReferenceId: payoutId });

  // The webhook wins the race and records the real UTR.
  const outcome = await processRazorpayPayoutWebhookEvent(ctx.deps, {
    eventId: `${FIXTURE_PREFIX}${RUN_MARKER}-evt-race`,
    payload: payoutEvent('payout.processed', { id: payoutId, status: 'processed', utr: 'UTR444444444' }),
  });
  assert.equal(outcome.status, 'ACK_SUCCESS');

  // The gateway call returns afterwards with its weaker answer.
  await applyGatewayPayoutResult(pool!, {
    settlementId,
    gatewayPayoutId: payoutId,
    gatewayStatus: 'processing',
    gatewayUtr: null,
    idempotencyKey: `${FIXTURE_PREFIX}${RUN_MARKER}-idem-race`,
  });

  const row = await readSettlement(settlementId);
  assert.equal(row.status, 'paid', 'a settled settlement must never be downgraded to processing');
  assert.equal(row.payout_utr, 'UTR444444444', 'the real UTR must never be replaced');
});

test('C3: a late payout.processed cannot resurrect a reversed settlement', async (t) => {
  const ctx = await webhookContext(t);
  if (!ctx) return;

  const payoutId = `${FIXTURE_PREFIX}${RUN_MARKER}-payout-reversed`;
  const settlementId = await insertFixture({ status: 'reversed', payoutReferenceId: payoutId });

  const outcome = await processRazorpayPayoutWebhookEvent(ctx.deps, {
    eventId: `${FIXTURE_PREFIX}${RUN_MARKER}-evt-late-processed`,
    payload: payoutEvent('payout.processed', { id: payoutId, status: 'processed', utr: 'UTR555555555' }),
  });

  assert.equal(outcome.status, 'ACK_SUCCESS');
  assert.equal(outcome.settlement_status, 'unchanged');

  const row = await readSettlement(settlementId);
  assert.equal(row.status, 'reversed', 'a final settlement must never be reopened by a late event');
  assert.equal(row.payout_utr, null);
  assert.equal(ctx.journalCalls.length, 0, 'a resurrected settlement must not post a payout journal entry');
});

test('C3: a late payout.failed cannot downgrade a paid settlement', async (t) => {
  const ctx = await webhookContext(t);
  if (!ctx) return;

  const payoutId = `${FIXTURE_PREFIX}${RUN_MARKER}-payout-late-failed`;
  const settlementId = await insertFixture({ status: 'paid', payoutReferenceId: payoutId });
  await pool!.query(
    `UPDATE provider.provider_settlements SET payout_utr = $2 WHERE id = $1`,
    [settlementId, 'UTR666666666']
  );

  await processRazorpayPayoutWebhookEvent(ctx.deps, {
    eventId: `${FIXTURE_PREFIX}${RUN_MARKER}-evt-late-failed`,
    payload: payoutEvent('payout.failed', {
      id: payoutId,
      status: 'failed',
      failure_reason: 'ACCOUNT_CLOSED',
    }),
  });

  const row = await readSettlement(settlementId);
  assert.equal(row.status, 'paid', 'a settled settlement must never be downgraded by a late failure');
  assert.equal(row.payout_utr, 'UTR666666666');
});

// ── C3: a UTR is never fabricated ──────────────────────────────────────────

test('C3: a processed payout without a gateway UTR leaves payout_utr empty', async (t) => {
  const ctx = await webhookContext(t);
  if (!ctx) return;

  const payoutId = `${FIXTURE_PREFIX}${RUN_MARKER}-payout-noutr`;
  const settlementId = await insertFixture({ status: 'processing', payoutReferenceId: payoutId });

  await processRazorpayPayoutWebhookEvent(ctx.deps, {
    eventId: `${FIXTURE_PREFIX}${RUN_MARKER}-evt-noutr`,
    payload: payoutEvent('payout.processed', { id: payoutId, status: 'processed' }),
  });

  const row = await readSettlement(settlementId);
  assert.equal(row.status, 'paid');
  assert.equal(row.payout_utr, null, 'a UTR must never be fabricated');
});

test('C3: a processor answer without a gateway UTR leaves payout_utr empty', async (t) => {
  const ctx = await webhookContext(t);
  if (!ctx) return;

  const settlementId = await insertFixture({ status: 'processing' });

  await applyGatewayPayoutResult(pool!, {
    settlementId,
    gatewayPayoutId: `${FIXTURE_PREFIX}${RUN_MARKER}-payout-noutr-processor`,
    gatewayStatus: 'processed',
    gatewayUtr: null,
    idempotencyKey: `${FIXTURE_PREFIX}${RUN_MARKER}-idem-noutr`,
  });

  const row = await readSettlement(settlementId);
  assert.equal(row.status, 'paid');
  assert.equal(row.payout_utr, null, 'a UTR must never be fabricated');
});

// ── H2: the provider-order webhook secret reaches the container ────────────

test('H2: docker-compose passes RAZORPAY_WEBHOOK_SECRET to provider-service', async (t) => {
  const fs = require('fs');
  const path = require('path');
  const composePath = path.resolve(__dirname, '..', '..', 'docker-compose.yml');
  const compose = fs.readFileSync(composePath, 'utf8');

  const providerBlock = compose.split(/\n {2}\S[^\n]*:\n/);
  const providerService = providerBlock.find((block: string) => block.includes('RAZORPAYX_PAYOUT_ACCOUNT_NUMBER'));
  assert.ok(providerService, 'the provider-service block must exist in docker-compose.yml');
  assert.ok(
    /RAZORPAY_WEBHOOK_SECRET=/.test(providerService),
    'provider-service must receive RAZORPAY_WEBHOOK_SECRET'
  );
});

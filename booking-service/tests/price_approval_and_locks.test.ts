/**
 * price_approval_and_locks.test.ts
 *
 * Two audit-fix contracts, asserted at the SQL boundary (same harness style
 * as recurring_recovery.test.ts — mock getDb/withTransaction, capture SQL):
 *
 *  A. PER-OCCURRENCE PRICE APPROVAL (design fix, migration 063):
 *     confirm-price must set `price_approved_for_occurrence = TRUE` on the
 *     single run and must NEVER touch `booking.recurring_plans` — approving
 *     one expensive occurrence may not authorize future ones. GREATEST()
 *     on the plan cap is explicitly forbidden.
 *
 *  B. DISPATCH PROVIDER LOCKING (P1-1):
 *     applyDispatchWriteBack takes the booking row lock AND the same
 *     provider advisory lock (`pg_advisory_xact_lock(hashtextextended(...))`)
 *     used by extend quote/approve, keyed on the provider USER id, before
 *     writing provider_id. A booking that went non-dispatchable is skipped
 *     without acquiring the provider lock.
 */

const queries: { sql: string; params: any[] }[] = [];

const runQuery = async (sql: any, params: any[] = []): Promise<any> => {
  queries.push({ sql: String(sql), params });
  return { rows: [], rowCount: 0 };
};

const pool: any = {
  query: jest.fn(runQuery),
  connect: jest.fn(async () => client),
};
const client: any = {
  query: jest.fn(runQuery),
  release: jest.fn(),
};

// Rows returned per statement, configurable per test.
let authUserRow: any = { id: 'user-1' };
let runRow: any = null;
let dispatchBookingRow: any = null;

pool.query.mockImplementation(async (sql: any, params: any[] = []) => {
  queries.push({ sql: String(sql), params });
  const s = String(sql);
  if (/SELECT id FROM auth\.users WHERE id = public\.try_uuid/.test(s)) {
    return { rows: authUserRow ? [authUserRow] : [] };
  }
  if (/SELECT \* FROM booking\.recurring_runs/.test(s)) {
    return { rows: runRow ? [runRow] : [] };
  }
  if (/UPDATE booking\.recurring_runs/.test(s)) {
    // Echo a plausible post-update row (confirm sets PENDING, decline SKIPPED).
    const becameSkipped = /'SKIPPED'/.test(s);
    return {
      rows: [{
        id: runRow?.id || 'run-1',
        status: becameSkipped ? 'SKIPPED' : 'PENDING',
        computed_price: runRow?.computed_price ?? null,
        price_approved_for_occurrence: !becameSkipped,
      }],
    };
  }
  return { rows: [], rowCount: 0 };
});

client.query.mockImplementation(async (sql: any, params: any[] = []) => {
  queries.push({ sql: String(sql), params });
  const s = String(sql);
  if (/FROM booking\.bookings/.test(s) && /FOR UPDATE/.test(s)) {
    return { rows: dispatchBookingRow ? [dispatchBookingRow] : [] };
  }
  return { rows: [], rowCount: 0 };
});

jest.mock('../src/config/db', () => ({
  __esModule: true,
  default: pool,
  getDb: jest.fn(() => pool),
}));

jest.mock('@bharatclap/shared', () => ({
  __esModule: true,
  withTransaction: jest.fn(async (_p: any, fn: (c: any) => Promise<any>) => fn(client)),
  getInternalServiceKey: jest.fn(() => 'test-key'),
  // bookingDispatchService reads the Redis connection off the shared config at
  // import time, so the module could not even be loaded without it.
  config: { redis: { host: '127.0.0.1', port: 6379 } },
}));

jest.mock('../src/utils/internalApi', () => ({
  __esModule: true,
  getCatalogBatch: jest.fn(async () => ({ subservices: [] })),
  getAddressesBatch: jest.fn(async () => []),
  sendNotification: jest.fn(async () => undefined),
  sendAdminNotification: jest.fn(async () => undefined),
  sendProviderNotification: jest.fn(async () => undefined),
}));

jest.mock('../src/repositories/recurringPlanRepository', () => ({
  __esModule: true,
  RecurringPlanRepository: {
    findById: jest.fn(async () => ({ id: 'plan-1', user_id: 'user-1' })),
  },
  mapPlanRow: (r: any) => r,
}));

jest.mock('../src/repositories/bookingRepository', () => ({
  __esModule: true,
  mapBookingRow: (r: any) => r,
}));

import {
  confirmRecurringRunPrice,
  declineRecurringRunPrice,
} from '../src/controllers/booking/recurringPlanController';
import { applyDispatchWriteBack } from '../src/services/bookingDispatchService';

const makeRes = () => {
  const res: any = {
    statusCode: 0,
    payload: null as any,
    status(code: number) { this.statusCode = code; return this; },
    json(data: any) { this.payload = data; return this; },
  };
  return res;
};

const planReq = () => ({
  user: { _id: 'user-1' },
  params: { id: 'plan-1', runId: 'run-1' },
}) as any;

beforeEach(() => {
  queries.length = 0;
  authUserRow = { id: 'user-1' };
  runRow = {
    id: 'run-1', plan_id: 'plan-1', status: 'AWAITING_PRICE_APPROVAL',
    computed_price: '500.00', scheduled_for: new Date(),
  };
  dispatchBookingRow = null;
  client.query.mockClear();
  pool.query.mockClear();
});

describe('A. per-occurrence price approval (no plan-cap mutation)', () => {
  it('confirm-price flags ONLY the run and never updates recurring_plans', async () => {
    const res = makeRes();
    await confirmRecurringRunPrice(planReq(), res);

    expect(res.payload?.success).toBe(true);

    const update = queries.find((q) => /UPDATE booking\.recurring_runs/.test(q.sql));
    expect(update).toBeDefined();
    expect(update!.sql).toMatch(/price_approved_for_occurrence = TRUE/);
    expect(update!.sql).toMatch(/status = 'PENDING'/);
    // The whole point: the plan's permanent cap is untouched.
    expect(queries.some((q) => /UPDATE booking\.recurring_plans/.test(q.sql))).toBe(false);
    expect(queries.some((q) => /GREATEST/i.test(q.sql))).toBe(false);
  });

  it('decline-price terminally skips the run and never updates recurring_plans', async () => {
    const res = makeRes();
    await declineRecurringRunPrice(planReq(), res);

    expect(res.payload?.success).toBe(true);
    const update = queries.find((q) => /UPDATE booking\.recurring_runs/.test(q.sql));
    expect(update!.sql).toMatch(/status = 'SKIPPED'/);
    expect(queries.some((q) => /UPDATE booking\.recurring_plans/.test(q.sql))).toBe(false);
    expect(queries.some((q) => /GREATEST/i.test(q.sql))).toBe(false);
  });

  it('rejects a run that is not awaiting approval with 409 and writes nothing', async () => {
    runRow = { ...runRow, status: 'CREATED' };
    const res = makeRes();
    await confirmRecurringRunPrice(planReq(), res);

    expect(res.statusCode).toBe(409);
    expect(queries.some((q) => /UPDATE booking\.recurring_runs/.test(q.sql))).toBe(false);
  });

  it('non-owner cannot act on the plan', async () => {
    authUserRow = { id: 'someone-else' };
    const res = makeRes();
    await confirmRecurringRunPrice(planReq(), res);
    expect(res.statusCode).toBe(403);
  });
});

describe('B. dispatch write-back takes the provider advisory lock (P1-1)', () => {
  it('locks the booking row, then the provider, then writes provider_id', async () => {
    dispatchBookingRow = { id: 'bk-uuid-1', status: 'provider_searching' };

    const ok = await applyDispatchWriteBack({ bookingRef: 'BK1', providerUserId: 'prov-user-1' });
    expect(ok).toBe(true);

    const sqls = queries.map((q) => q.sql);
    const rowLock = sqls.findIndex((s) => /FROM booking\.bookings/.test(s) && /FOR UPDATE/.test(s));
    const advisory = sqls.findIndex((s) => /pg_advisory_xact_lock\(hashtextextended/.test(s));
    const write = sqls.findIndex((s) => /UPDATE booking\.bookings/.test(s) && /provider_id =/.test(s));

    expect(rowLock).toBeGreaterThanOrEqual(0);
    expect(advisory).toBeGreaterThan(rowLock); // provider lock AFTER row lock (ordering)
    expect(write).toBeGreaterThan(advisory);   // write only under both locks

    const lockParams = queries[advisory].params;
    expect(lockParams[0]).toBe('prov-user-1'); // keyed on the provider USER id
  });

  it('skips a booking that already went terminal without taking the provider lock', async () => {
    dispatchBookingRow = { id: 'bk-uuid-1', status: 'assigned' };

    const ok = await applyDispatchWriteBack({ bookingRef: 'BK1', providerUserId: 'prov-user-1' });
    expect(ok).toBe(false);

    expect(queries.some((q) => /pg_advisory_xact_lock/.test(q.sql))).toBe(false);
    expect(queries.some((q) => /UPDATE booking\.bookings/.test(q.sql))).toBe(false);
  });
});

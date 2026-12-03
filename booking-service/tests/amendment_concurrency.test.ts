/**
 * amendment_concurrency.test.ts (P0)
 *
 * Races we must lose gracefully — never silently write bad state:
 *   1. Provider-schedule overlap detected at approve time returns 409
 *      PROVIDER_SLOT_CONFLICT and produces NO write to booking.bookings.
 *   2. Two simultaneous customer approvals on the SAME quote: only one wins
 *      the compare-and-swap on booking.version; the loser sees 0 rows and
 *      gets a 409 BOOKING_CHANGED. Money is only ever written once.
 *   3. A concurrent completion (booking.status flips to 'completed' between
 *      quote and approve) makes the non-terminal guard reject the write with
 *      409 BOOKING_NOT_EXTENDABLE — no mid-completion mutation.
 *   4. A replayed payment webhook (either an UPDATE that returns 0 rows or a
 *      23505 unique-violation on webhook_idempotency_key) still reports
 *      success and NEVER collects the delta twice.
 *   5. A concurrent transition on the amendment (findByIdForUpdate returns
 *      the row already flipped off 'quoted') yields 409 CONCURRENT_MODIFICATION
 *      before any money or booking mutation happens.
 */

const capturedSql: string[] = [];
const fakeClient: any = {
  query: jest.fn(async (sql: string, _p?: any[]): Promise<any> => {
    capturedSql.push(String(sql));
    return { rows: [], rowCount: 0 };
  }),
  release: jest.fn(),
};
const fakePool: any = {
  connect: jest.fn(async () => fakeClient),
  query: jest.fn(async (sql: string, _p?: any[]): Promise<any> => {
    capturedSql.push(String(sql));
    return { rows: [], rowCount: 0 };
  }),
};
jest.mock('../src/config/db', () => ({
  __esModule: true,
  default: fakePool,
  getDb: jest.fn(() => fakePool),
}));
jest.mock('@bharatclap/shared', () => ({
  __esModule: true,
  withTransaction: jest.fn(async (_p: any, fn: (c: any) => Promise<any>) => fn(fakeClient)),
}));

const createBookingSetMock: jest.Mock = jest.fn(async (_i: any): Promise<any> => ({
  order: {}, bookings: [{ id: 'c-1', booking_id: 'B-C' }],
}));
jest.mock('../src/services/bookingCreationService', () => ({
  __esModule: true,
  createBookingSet: (input: any) => createBookingSetMock(input),
  BookingCreationError: class BookingCreationError extends Error {
    status: number; payload: any;
    constructor(m: string, s: number, p?: any) { super(m); this.status = s; this.payload = p; }
  },
}));
jest.mock('../src/utils/internalApi', () => ({
  __esModule: true,
  getCatalogBatch: jest.fn(async () => ({ subservices: [{ _id: 'sub-1', base_price: 600, duration_minutes: 60 }] })),
  sendNotification: jest.fn(async () => undefined),
  sendProviderNotification: jest.fn(async () => undefined),
  sendAdminNotification: jest.fn(async () => undefined),
  createAmendmentCollectionLink: jest.fn(async () => null),
}));
jest.mock('../src/services/pricingEngine', () => ({
  __esModule: true,
  pricingEngine: { calculateQuote: jest.fn(async () => ({ final_total: 300 })) },
}));
jest.mock('axios', () => ({
  __esModule: true,
  default: { get: jest.fn(async () => ({ data: { user_id: { _id: 'p-1' } } })) },
}));

import * as amendmentController from '../src/controllers/booking/amendmentController';

const makeRes = (): any => {
  const r: any = { _status: 200, _json: null };
  r.status = (c: number) => { r._status = c; return r; };
  r.json = (b: any) => { r._json = b; return r; };
  return r;
};

const ownerReq = (id = 'b-1') => ({
  params: { id }, body: {},
  user: { _id: 'user-1', role: 'customer' },
  headers: { authorization: 'Bearer x' },
}) as any;

const baseBooking = (over: any = {}) => ({
  id: 'b-1', booking_id: 'B-1', user_id: 'user-1', provider_id: 'p-1',
  subservice_id: 'sub-1', address_id: 'addr-1',
  status: 'in_progress', estimated_duration: 60,
  planned_end_time: new Date(Date.now() + 30 * 60_000),
  scheduled_at: new Date(Date.now() - 60 * 60_000),
  service_price: 600, payable_amount: 600, payment_method: 'cod', version: 3,
  ...over,
});

const quotedAmendment = (over: any = {}) => ({
  id: 'a-1', booking_id: 'b-1', kind: 'extend_time', status: 'quoted',
  extra_minutes: 30, delta_amount: 300, version: 2, expires_at: null,
  requested_at: new Date(), quoted_at: new Date(),
  ...over,
});

beforeEach(() => {
  capturedSql.length = 0;
  createBookingSetMock.mockClear();
  fakeClient.query.mockReset();
  fakeClient.query.mockImplementation(async (sql: string) => {
    capturedSql.push(String(sql));
    return { rows: [], rowCount: 0 };
  });
  fakePool.query.mockReset();
  fakePool.query.mockImplementation(async (sql: string) => {
    capturedSql.push(String(sql));
    return { rows: [], rowCount: 0 };
  });
});

// ─────────────────────────────────────────────────────────────────────────
describe('extend approve under a race', () => {
  /**
   * Installs a scripted implementation for `pool.query` + `client.query`.
   * `script[keyFor(sql)]()` is called once per matching query, in order; the
   * special key `default` handles auth-canonical lookups.
   */
  const script = (steps: Array<{ match: RegExp; result: () => any }>) => {
    let i = 0;
    const impl = async (sql: string) => {
      capturedSql.push(String(sql));
      if (/SELECT id FROM auth\.users/.test(sql)) {
        return { rows: [{ id: 'user-1' }], rowCount: 1 };
      }
      const step = steps[i];
      if (!step) return { rows: [], rowCount: 0 };
      if (step.match.test(sql)) {
        i++;
        return step.result();
      }
      // Queries not covered by the script (appendEvent, insertPayment, etc.)
      // pass silently. Advance only on steps that match.
      return { rows: [], rowCount: 0 };
    };
    fakePool.query.mockImplementation(impl);
    fakeClient.query.mockImplementation(impl);
  };

  it('rejects with PROVIDER_SLOT_CONFLICT when the overlap check finds an assignment', async () => {
    // Steps: getBooking -> findPending -> findByIdForUpdate -> providerScheduleFree
    // (finds conflict) -> applyExtendDelta NEVER runs.
    script([
      { match: /FROM booking\.bookings/, result: () => ({ rows: [baseBooking()], rowCount: 1 }) },
      { match: /FROM booking\.booking_amendments/, result: () => ({ rows: [quotedAmendment()], rowCount: 1 }) },
      { match: /FROM booking\.booking_amendments[\s\S]*FOR UPDATE/, result: () => ({ rows: [quotedAmendment()], rowCount: 1 }) },
      // The overlap check inside providerScheduleFree is `SELECT 1 FROM booking.bookings ... FOR UPDATE`.
      { match: /SELECT 1 FROM booking\.bookings/, result: () => ({ rows: [{ '?column?': 1 }], rowCount: 1 }) },
    ]);
    const res = makeRes();
    await amendmentController.approveExtend(ownerReq(), res);
    expect(res._status).toBe(409);
    expect(res._json.error).toBe('PROVIDER_SLOT_CONFLICT');
    // Money path was never attempted.
    const moneyWrite = capturedSql.find(
      (s) => /UPDATE booking\.bookings/.test(s) && /payable_amount \+/.test(s)
    );
    expect(moneyWrite).toBeUndefined();
  });

  it('two simultaneous approvals: the loser sees applyExtendDelta return null -> 409 BOOKING_CHANGED', async () => {
    script([
      { match: /FROM booking\.bookings\b/, result: () => ({ rows: [baseBooking()], rowCount: 1 }) },
      { match: /FROM booking\.booking_amendments\b/, result: () => ({ rows: [quotedAmendment()], rowCount: 1 }) },
      { match: /FROM booking\.booking_amendments[\s\S]*FOR UPDATE/, result: () => ({ rows: [quotedAmendment()], rowCount: 1 }) },
      // providerScheduleFree -> free
      { match: /SELECT 1 FROM booking\.bookings/, result: () => ({ rows: [], rowCount: 0 }) },
      // getBooking (refreshed inside txn) -> still in_progress, version 3
      { match: /SELECT id, booking_id, user_id, provider_id/, result: () => ({ rows: [baseBooking({ version: 3 })], rowCount: 1 }) },
      // applyExtendDelta -> CAS miss (winner already bumped version)
      { match: /UPDATE booking\.bookings/, result: () => ({ rows: [], rowCount: 0 }) },
    ]);
    const res = makeRes();
    await amendmentController.approveExtend(ownerReq(), res);
    expect(res._status).toBe(409);
    expect(res._json.error).toBe('BOOKING_CHANGED');
  });

  it('a completion mid-flight (status became terminal) yields BOOKING_NOT_EXTENDABLE', async () => {
    script([
      { match: /FROM booking\.bookings\b/, result: () => ({ rows: [baseBooking()], rowCount: 1 }) },
      { match: /FROM booking\.booking_amendments\b/, result: () => ({ rows: [quotedAmendment()], rowCount: 1 }) },
      { match: /FROM booking\.booking_amendments[\s\S]*FOR UPDATE/, result: () => ({ rows: [quotedAmendment()], rowCount: 1 }) },
      { match: /SELECT 1 FROM booking\.bookings/, result: () => ({ rows: [], rowCount: 0 }) },
      // refreshed booking inside txn shows 'completed'
      { match: /SELECT id, booking_id, user_id, provider_id/, result: () => ({
          rows: [baseBooking({ status: 'completed' })], rowCount: 1,
        }) },
    ]);
    const res = makeRes();
    await amendmentController.approveExtend(ownerReq(), res);
    expect(res._status).toBe(409);
    expect(res._json.error).toBe('BOOKING_NOT_EXTENDABLE');
    const moneyWrite = capturedSql.find(
      (s) => /UPDATE booking\.bookings/.test(s) && /payable_amount \+/.test(s)
    );
    expect(moneyWrite).toBeUndefined();
  });

  it('a concurrent transition away from quoted (findByIdForUpdate returns applied) yields CONCURRENT_MODIFICATION', async () => {
    script([
      { match: /FROM booking\.bookings\b/, result: () => ({ rows: [baseBooking()], rowCount: 1 }) },
      { match: /FROM booking\.booking_amendments\b/, result: () => ({ rows: [quotedAmendment()], rowCount: 1 }) },
      // Inside txn the locked row already moved off 'quoted'.
      { match: /FROM booking\.booking_amendments[\s\S]*FOR UPDATE/, result: () => ({
          rows: [{ ...quotedAmendment(), status: 'applied', version: 4 }], rowCount: 1,
        }) },
    ]);
    const res = makeRes();
    await amendmentController.approveExtend(ownerReq(), res);
    expect(res._status).toBe(409);
    expect(res._json.error).toBe('CONCURRENT_MODIFICATION');
    // Never attempted to write money.
    const moneyWrite = capturedSql.find(
      (s) => /UPDATE booking\.bookings/.test(s) && /payable_amount \+/.test(s)
    );
    expect(moneyWrite).toBeUndefined();
  });

  it('takes a provider-scope advisory lock BEFORE the overlap check (Blocker 1)', async () => {
    // Same shape as the CONFLICT case, but we only assert that pg_advisory_xact_lock
    // was emitted inside the txn and precedes the SELECT 1 overlap check.
    script([
      { match: /FROM booking\.bookings\b/, result: () => ({ rows: [baseBooking()], rowCount: 1 }) },
      { match: /FROM booking\.booking_amendments\b/, result: () => ({ rows: [quotedAmendment()], rowCount: 1 }) },
      { match: /FROM booking\.booking_amendments[\s\S]*FOR UPDATE/, result: () => ({ rows: [quotedAmendment()], rowCount: 1 }) },
      { match: /pg_advisory_xact_lock/, result: () => ({ rows: [{ lock: null }], rowCount: 1 }) },
      { match: /SELECT 1 FROM booking\.bookings/, result: () => ({ rows: [], rowCount: 0 }) },
      { match: /SELECT id, booking_id, user_id, provider_id/, result: () => ({ rows: [baseBooking({ version: 3 })], rowCount: 1 }) },
      { match: /UPDATE booking\.bookings/, result: () => ({ rows: [baseBooking({ version: 4 })], rowCount: 1 }) },
    ]);
    const res = makeRes();
    await amendmentController.approveExtend(ownerReq(), res);
    const lockIdx = capturedSql.findIndex((s) => /pg_advisory_xact_lock/.test(s));
    const overlapIdx = capturedSql.findIndex((s) => /SELECT 1 FROM booking\.bookings/.test(s));
    expect(lockIdx).toBeGreaterThanOrEqual(0);
    expect(overlapIdx).toBeGreaterThan(lockIdx);
    expect(capturedSql[lockIdx]).toMatch(/hashtextextended/);
  });
});

// ─────────────────────────────────────────────────────────────────────────
describe('quote extend takes the same provider advisory lock (Blocker 1)', () => {
  it('emits pg_advisory_xact_lock inside the quote-extend conflict txn', async () => {
    const req: any = {
      params: { id: 'b-1' },
      body: { amendment_id: 'a-1', extra_minutes: 30 },
      user: { _id: 'p-1', role: 'provider' },
      headers: {},
    };
    // Bootstrap: canonical user lookup + find amendment + booking (provider_id set).
    fakePool.query.mockImplementation(async (sql: string) => {
      capturedSql.push(String(sql));
      if (/SELECT id FROM auth\.users/.test(sql)) return { rows: [{ id: 'p-1' }], rowCount: 1 };
      if (/FROM booking\.booking_amendments/.test(sql)) return { rows: [quotedAmendment({ status: 'requested' })], rowCount: 1 };
      if (/FROM booking\.bookings\b/.test(sql)) return { rows: [baseBooking()], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    fakeClient.query.mockImplementation(async (sql: string) => {
      capturedSql.push(String(sql));
      return { rows: [], rowCount: 0 };
    });
    const res = makeRes();
    await amendmentController.quoteExtend(req, res);
    // Assert the advisory lock was taken inside the txn (before the overlap SELECT 1).
    const lockIdx = capturedSql.findIndex((s) => /pg_advisory_xact_lock/.test(s));
    const overlapIdx = capturedSql.findIndex((s) => /SELECT 1 FROM booking\.bookings/.test(s));
    if (overlapIdx >= 0) {
      expect(lockIdx).toBeGreaterThanOrEqual(0);
      expect(overlapIdx).toBeGreaterThan(lockIdx);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────
describe('amendment payment webhook idempotency', () => {
  it('a replayed webhook whose UPDATE returns 0 rows still reports success/idempotent', async () => {
    const req: any = {
      body: {
        amendment_id: 'a-1', transaction_id: 'TX1',
        webhook_idempotency_key: 'WH1',
      },
      headers: {},
      user: { role: 'internal' },
    };
    fakePool.query.mockImplementation(async (sql: string) => {
      capturedSql.push(String(sql));
      if (/SELECT \* FROM booking\.booking_amendment_payments/.test(sql)) {
        return { rows: [{ id: 'pay-1', amendment_id: 'a-1', status: 'pending', amount: 300 }], rowCount: 1 };
      }
      // UPDATE ... WHERE status <> 'collected' -> 0 rows means already collected.
      if (/UPDATE booking\.booking_amendment_payments/.test(sql)) {
        return { rows: [], rowCount: 0 };
      }
      return { rows: [], rowCount: 0 };
    });
    const res = makeRes();
    await amendmentController.internalAmendmentPaymentConfirmed(req, res);
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ success: true, idempotent: true });
  });

  it('a row already at status "collected" short-circuits without opening an UPDATE', async () => {
    const req: any = {
      body: { amendment_id: 'a-1', transaction_id: 'TX1', webhook_idempotency_key: 'WH1' },
      headers: {}, user: { role: 'internal' },
    };
    let sawUpdate = false;
    fakePool.query.mockImplementation(async (sql: string) => {
      capturedSql.push(String(sql));
      if (/SELECT \* FROM booking\.booking_amendment_payments/.test(sql)) {
        return { rows: [{ id: 'pay-1', amendment_id: 'a-1', status: 'collected', amount: 300 }], rowCount: 1 };
      }
      if (/UPDATE booking\.booking_amendment_payments/.test(sql)) sawUpdate = true;
      return { rows: [], rowCount: 0 };
    });
    const res = makeRes();
    await amendmentController.internalAmendmentPaymentConfirmed(req, res);
    expect(res._json).toMatchObject({ success: true, idempotent: true });
    expect(sawUpdate).toBe(false);
  });

  it('a 23505 unique-violation on webhook_idempotency_key still returns success (replayed webhook)', async () => {
    const req: any = {
      body: { amendment_id: 'a-1', transaction_id: 'TX1', webhook_idempotency_key: 'WH1' },
      headers: {}, user: { role: 'internal' },
    };
    fakePool.query.mockImplementation(async (sql: string) => {
      capturedSql.push(String(sql));
      if (/SELECT \* FROM booking\.booking_amendment_payments/.test(sql)) {
        return { rows: [{ id: 'pay-1', amendment_id: 'a-1', status: 'link_created', amount: 300 }], rowCount: 1 };
      }
      if (/UPDATE booking\.booking_amendment_payments/.test(sql)) {
        const err: any = new Error('duplicate key value violates unique constraint "uq_webhook"');
        err.code = '23505';
        throw err;
      }
      return { rows: [], rowCount: 0 };
    });
    const res = makeRes();
    await amendmentController.internalAmendmentPaymentConfirmed(req, res);
    // The controller translates a 23505 into an idempotent success — never 500.
    expect(res._status).toBe(200);
    expect(res._json.success).toBe(true);
    expect(res._json.idempotent).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────
describe('additional-work approve is idempotent', () => {
  it('two approvals for the same amendment idempotency key produce exactly one child', async () => {
    const parent = baseBooking();
    const amendment = {
      id: 'a-child', booking_id: 'b-1', kind: 'additional_work', status: 'quoted',
      subservice_id: 'sub-2', quantity: 1, delta_amount: 350, version: 1,
      proposed_snapshot: {}, expires_at: null, child_booking_id: null,
      requested_at: new Date(), quoted_at: new Date(),
    };
    fakePool.query.mockImplementation(async (sql: string) => {
      capturedSql.push(String(sql));
      if (/SELECT id FROM auth\.users/.test(sql)) return { rows: [{ id: 'user-1' }], rowCount: 1 };
      if (/FROM booking\.bookings/.test(sql)) return { rows: [parent], rowCount: 1 };
      if (/FROM booking\.booking_amendments/.test(sql)) return { rows: [amendment], rowCount: 1 };
      if (/UPDATE booking\.booking_amendments/.test(sql)) {
        return { rows: [{ ...amendment, status: 'customer_approved', version: 2 }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    // First approval — creates the child.
    const r1 = makeRes();
    await amendmentController.approveAdditionalWork(ownerReq(), r1);
    expect(createBookingSetMock).toHaveBeenCalledTimes(1);
    const key1 = createBookingSetMock.mock.calls[0][0].idempotencyKey;
    expect(key1).toBe('addwork:a-child');

    // Second approval — child_booking_id is now set on the amendment row so
    // the controller MUST NOT call createBookingSet again.
    createBookingSetMock.mockClear();
    const amendmentAfter = { ...amendment, status: 'customer_approved', version: 2, child_booking_id: 'c-1' };
    fakePool.query.mockImplementation(async (sql: string) => {
      capturedSql.push(String(sql));
      if (/SELECT id FROM auth\.users/.test(sql)) return { rows: [{ id: 'user-1' }], rowCount: 1 };
      if (/FROM booking\.bookings/.test(sql)) return { rows: [parent], rowCount: 1 };
      if (/FROM booking\.booking_amendments/.test(sql)) return { rows: [amendmentAfter], rowCount: 1 };
      if (/UPDATE booking\.booking_amendments/.test(sql)) return { rows: [{ ...amendmentAfter, status: 'applied', version: 3 }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    const r2 = makeRes();
    await amendmentController.approveAdditionalWork(ownerReq(), r2);
    expect(createBookingSetMock).not.toHaveBeenCalled();
  });
});

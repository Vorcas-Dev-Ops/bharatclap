/**
 * BOOKING-SERVICE SECURITY GUARDS — regression suite.
 *
 * Locks in three fixes:
 *
 *  1. `PUT /api/admin/refund-policy` (the platform's refund PERCENTAGE) must be
 *     guarded exactly like its sibling policies — `protect, admin,
 *     checkPermission('settings','edit')`. It used to be mounted with no
 *     middleware at all, so ANY caller could rewrite the money the platform
 *     refunds.
 *
 *  2. `GET /api/pricing/quote/:quoteId` must sit behind `protect`: quote ids
 *     are timestamp-based (`QT-<ms>-<4 digits>`) and therefore guessable, and
 *     the response carries the internal pricing snapshot (items, tax split,
 *     discount + commission rules).
 *
 *  3. `POST /api/bookings/:id/arrival-check` may only be performed by the
 *     provider ASSIGNED to the booking (or an admin), and the customer
 *     location used for the 100 m geofence must come from the booking's saved
 *     address — never from the request body. The destination used to be
 *     client-supplied, so the geofence was self-referential: sending the same
 *     coordinate pair twice always landed 0 m away.
 */

// ── Mocks (before imports) ──────────────────────────────────────────────────
const capturedSql: Array<{ sql: string; params: any[] }> = [];
let addressRow: any = { latitude: 12.9716, longitude: 77.5946 };
let updateRowCount = 1;

const pool: any = {
  query: jest.fn(async (sql: any, params: any[] = []) => {
    const s = String(sql);
    capturedSql.push({ sql: s, params });
    if (/FROM auth\.addresses/.test(s)) return { rows: addressRow ? [addressRow] : [], rowCount: addressRow ? 1 : 0 };
    if (/UPDATE booking\.bookings/.test(s)) return { rows: [{ id: 'b-1' }], rowCount: updateRowCount };
    return { rows: [], rowCount: 0 };
  }),
};

jest.mock('../src/config/db', () => ({ __esModule: true, default: pool, getDb: jest.fn(() => pool) }));

jest.mock('@bharatclap/shared', () => {
  // Keep every real export (the shared vocabulary modules included) and
  // override only the edges this suite needs to control. A wholesale
  // replacement made every NEW shared export invisible to the code under
  // test, which is how a pure refactor ends up failing a suite.
  const actual = jest.requireActual('@bharatclap/shared');
  class NotFoundError extends Error {
    status = 404;
    constructor(message: string) { super(message); this.name = 'NotFoundError'; }
  }
  class BusinessError extends Error {
    code?: string;
    constructor(message: string, code?: string) { super(message); this.code = code; this.name = 'BusinessError'; }
  }
  return {
    ...actual,
    __esModule: true,
    NotFoundError,
    BusinessError,
    ErrorCodes: { VALIDATION_ERROR: 'VALIDATION_ERROR', UNAUTHORIZED: 'UNAUTHORIZED', INTERNAL_ERROR: 'INTERNAL_ERROR' },
    sendSuccess: (res: any, code: number, message: string, data?: any) => res.status(code).json({ success: true, message, data }),
    sendError: (res: any, code: number, message: string, errorCode?: string) =>
      res.status(code).json({ success: false, message, errorCode }),
    // Imported by the route -> controller -> repository chain under test.
    equalJitterDelayMs: jest.fn(() => 0),
    getInternalServiceKey: jest.fn(() => 'test-key'),
    installCircuitBreaker: jest.fn(),
    sleep: jest.fn(async () => undefined),
    logSystemInfo: jest.fn(async () => undefined),
    withTransaction: jest.fn(async (_p: any, fn: (c: any) => Promise<any>) =>
      fn({ query: jest.fn(async () => ({ rows: [], rowCount: 0 })) })),
  };
});

// The policy controllers read the Redis cache on import.
jest.mock('../src/config/redis', () => ({
  __esModule: true,
  default: { status: 'ready' },
  getCache: jest.fn(async () => null),
  setCache: jest.fn(async () => undefined),
  deleteCache: jest.fn(async () => undefined),
}));

// The controller only uses AuthRequest as a TYPE, so the middleware module is
// never executed here — it is mocked to keep the import graph small.
jest.mock('../src/middleware/authMiddleware', () => ({
  __esModule: true,
  protect: jest.fn(),
  admin: jest.fn(),
  checkPermission: jest.fn(() => jest.fn()),
}));

let bookingRow: any = {
  id: 'b-1',
  booking_id: 'B-1',
  user_id: 'cust-1',
  provider_id: 'prov-user-1',
  address_id: 'addr-1',
  status: 'on_the_way',
};
jest.mock('../src/repositories/bookingRepository', () => ({
  __esModule: true,
  mapBookingRow: (r: any) => r,
  BookingRepository: { findById: jest.fn(async () => ({ ...bookingRow })) },
}));

import { validateProviderArrival } from '../src/controllers/providerJobExecutionController';
import { protect, admin, checkPermission } from '../src/middleware/authMiddleware';
import { updateRefundPolicy } from '../src/controllers/refundPolicyController';
import { getQuoteDetails } from '../src/controllers/pricingController';
import refundPolicyRoutes from '../src/routes/refundPolicyRoutes';
import gracePolicyRoutes from '../src/routes/gracePolicyRoutes';
import pricingRoutes from '../src/routes/pricingRoutes';

function makeRes() {
  const res: any = {};
  res.status = jest.fn((code: number) => { res._code = code; return res; });
  res.json = jest.fn((body: any) => { res._body = body; return res; });
  return res;
}

/** The handler stack of one route on an Express router, in order. */
const handlersFor = (router: any, method: string, path: string): any[] => {
  const layer = (router?.stack || []).find(
    (l: any) => l.route && l.route.path === path && !!l.route.methods[method]
  );
  return layer?.route?.stack?.map((h: any) => h.handle) ?? [];
};

describe('route guards (structural)', () => {
  it('guards the refund-policy WRITE like its sibling policies', () => {
    const handlers = handlersFor(refundPolicyRoutes, 'put', '/');
    expect(handlers.length).toBe(4);
    expect(handlers[0]).toBe(protect);
    expect(handlers[1]).toBe(admin);
    expect(handlers[3]).toBe(updateRefundPolicy);
    // The 3rd handler IS a canonical permission gate, and it is the settings:edit one.
    const gates = (checkPermission as unknown as jest.Mock).mock.results.map((r: any) => r.value);
    expect(gates).toContain(handlers[2]);
    expect(checkPermission).toHaveBeenCalledWith('settings', 'edit');
  });

  it('keeps the refund-policy READ public (the customer policy page needs it)', () => {
    const handlers = handlersFor(refundPolicyRoutes, 'get', '/');
    expect(handlers.length).toBe(1);
    expect(handlers[0].name).toBe('getRefundPolicy');
  });

  it('refund-policy now has the SAME guard shape as the grace policy', () => {
    const refund = handlersFor(refundPolicyRoutes, 'put', '/');
    const grace = handlersFor(gracePolicyRoutes, 'put', '/');
    expect(refund.length).toBe(grace.length);
    expect(refund[0]).toBe(grace[0]);
    expect(refund[1]).toBe(grace[1]);
  });

  it('protects the pricing-quote READ (guessable ids + internal pricing snapshot)', () => {
    const handlers = handlersFor(pricingRoutes, 'get', '/quote/:quoteId');
    expect(handlers.length).toBe(2);
    expect(handlers[0]).toBe(protect);
    expect(handlers[1]).toBe(getQuoteDetails);
  });
});

describe('arrival-check authorization', () => {
  beforeEach(() => {
    capturedSql.length = 0;
    addressRow = { latitude: 12.9716, longitude: 77.5946 };
    updateRowCount = 1;
    bookingRow = {
      id: 'b-1', booking_id: 'B-1', user_id: 'cust-1',
      provider_id: 'prov-user-1', address_id: 'addr-1', status: 'on_the_way',
    };
  });

  const run = async (user: any, body: any) => {
    const req: any = { params: { id: 'b-1' }, body, user, headers: {} };
    const res = makeRes();
    let nextError: any = null;
    await validateProviderArrival(req, res, (err: any) => { nextError = err; });
    return { res, nextError };
  };

  const updates = () => capturedSql.filter((c) => /UPDATE booking\.bookings/.test(c.sql));

  it('refuses a caller who is not the assigned provider', async () => {
    const { res } = await run({ _id: 'cust-1', role: 'customer' }, { providerLat: 12.9716, providerLng: 77.5946 });
    expect(res._code).toBe(403);
    expect(updates()).toHaveLength(0);
  });

  it('refuses an unauthenticated caller', async () => {
    const { res } = await run(undefined, { providerLat: 12.9716, providerLng: 77.5946 });
    expect(res._code).toBe(403);
    expect(updates()).toHaveLength(0);
  });

  it('refuses a DIFFERENT provider', async () => {
    const { res } = await run({ _id: 'prov-user-2', role: 'provider' }, { providerLat: 12.9716, providerLng: 77.5946 });
    expect(res._code).toBe(403);
    expect(updates()).toHaveLength(0);
  });

  it('ignores client-supplied customer coordinates (no self-referential geofence)', async () => {
    // The caller sends the SAME pair for provider and customer and claims to be
    // at the customer's location. The destination now comes from the saved
    // address (~1 km away), so arrival must be refused.
    const { res } = await run(
      { _id: 'prov-user-1', role: 'provider' },
      { providerLat: 12.9896, providerLng: 77.6046, customerLat: 12.9896, customerLng: 77.6046 }
    );
    expect(res._code).toBe(400);
    expect(res._body?.message).toMatch(/meters away/);
    expect(updates()).toHaveLength(0);
  });

  it('accepts the assigned provider when genuinely near the saved address', async () => {
    const { res } = await run({ _id: 'prov-user-1', role: 'provider' }, { providerLat: 12.9717, providerLng: 77.5947 });
    expect(res._code).toBe(200);
    expect(res._body?.data?.arrived).toBe(true);
    const written = updates();
    expect(written).toHaveLength(1);
    expect(written[0].sql).toMatch(/status = 'arrived'/);
    // The write is a compare-and-set on the status that was read.
    expect(written[0].sql).toMatch(/AND status = \$3/);
    expect(written[0].params[2]).toBe('on_the_way');
  });

  it('lets an admin with an assigned sub-role record arrival', async () => {
    const { res } = await run(
      { _id: 'adm-1', role: 'admin', admin_role: 'super_admin' },
      { providerLat: 12.9717, providerLng: 77.5947 }
    );
    expect(res._code).toBe(200);
    expect(updates()).toHaveLength(1);
  });

  it('does not treat the legacy role claim as admin scope', async () => {
    const { res } = await run({ _id: 'adm-1', role: 'admin' }, { providerLat: 12.9717, providerLng: 77.5947 });
    expect(res._code).toBe(403);
    expect(updates()).toHaveLength(0);
  });

  it('refuses to resurrect a cancelled booking', async () => {
    bookingRow = { ...bookingRow, status: 'cancelled' };
    const { res } = await run({ _id: 'prov-user-1', role: 'provider' }, { providerLat: 12.9717, providerLng: 77.5947 });
    expect(res._code).toBe(409);
    expect(updates()).toHaveLength(0);
  });

  it('fails closed when the booking has no resolvable service address', async () => {
    addressRow = null;
    const { res } = await run({ _id: 'prov-user-1', role: 'provider' }, { providerLat: 12.9717, providerLng: 77.5947 });
    expect(res._code).toBe(422);
    expect(updates()).toHaveLength(0);
  });

  it('rejects impossible provider coordinates', async () => {
    const { res, nextError } = await run({ _id: 'prov-user-1', role: 'provider' }, { providerLat: 999, providerLng: 77.5947 });
    expect(nextError).toBeTruthy();
    expect(updates()).toHaveLength(0);
  });

  it('reports a lost race instead of overwriting a concurrent status change', async () => {
    updateRowCount = 0;
    const { res } = await run({ _id: 'prov-user-1', role: 'provider' }, { providerLat: 12.9717, providerLng: 77.5947 });
    expect(res._code).toBe(409);
  });
});
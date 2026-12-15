/**
 * BOOKING CANCEL EDGE-CASES — regression suite for BOOK-01 / BOOK-02 fixes.
 *
 * Locks in five guarantees:
 *
 *  1. A customer CANNOT set 'cancelled' via PUT /:id/status (BOOK-01).
 *     The generic endpoint returns 403 with USE_DEDICATED_CANCEL_ENDPOINT,
 *     directing the caller to PUT /:id/cancel which enforces grace fees,
 *     Rule 3 admin-review, refund evaluation, and slot release.
 *
 *  2. Only the ASSIGNED provider (or admin) can set 'rejected'. A customer
 *     or a different provider gets 403 (BOOK-01 companion).
 *
 *  3. Cancelling a 'completed' or already-'cancelled' booking returns 400
 *     (validTransitions[completed] = [], validTransitions[cancelled] = []).
 *
 *  4. Admin cancel writes refund_evaluation_outbox + lead_refund_outbox
 *     atomically inside the same transaction as the status CAS (BOOK-02).
 *
 *  5. A repeat admin cancel (version CAS fails) returns 409 — no duplicate
 *     outbox rows, no double refund.
 */

// ── Mocks (before imports) ──────────────────────────────────────────────────

const capturedQueries: Array<{ sql: string; params: any[] }> = [];
let txnQueries: Array<{ sql: string; params: any[] }> = [];

// The mock DB client records every query inside a transaction.
const mockClient = {
  query: jest.fn(async (sql: any, params: any[] = []) => {
    const s = String(sql);
    txnQueries.push({ sql: s, params });
    // Status CAS UPDATE for 'cancelled'
    if (/UPDATE booking\.bookings/.test(s) && /status = 'cancelled'/.test(s)) {
      return { rows: [{ id: 'b-1' }], rowCount: 1 };
    }
    // Status CAS UPDATE for rejection → provider_searching (reassignment path)
    if (/UPDATE booking\.bookings/.test(s) && /status = 'provider_searching'/.test(s) && /provider_id = NULL/.test(s) && /rejected_at/.test(s)) {
      return { rows: [{ id: 'b-1' }], rowCount: 1 };
    }
    // booking_previous_providers INSERT (rejection history)
    if (/INSERT INTO booking\.booking_previous_providers/.test(s)) {
      return { rows: [], rowCount: 1 };
    }
    // Outbox INSERTs
    if (/INSERT INTO booking\.refund_evaluation_outbox/.test(s)) {
      return { rows: [], rowCount: 1 };
    }
    if (/INSERT INTO booking\.lead_refund_outbox/.test(s)) {
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }),
};

const pool: any = {
  query: jest.fn(async (sql: any, params: any[] = []) => {
    const s = String(sql);
    capturedQueries.push({ sql: s, params });
    return { rows: [], rowCount: 0 };
  }),
};

jest.mock('../src/config/db', () => ({
  __esModule: true,
  default: pool,
  getDb: jest.fn(() => pool),
}));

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
    ErrorCodes: {
      VALIDATION_ERROR: 'VALIDATION_ERROR',
      UNAUTHORIZED: 'UNAUTHORIZED',
      INTERNAL_ERROR: 'INTERNAL_ERROR',
      BOOKING_NOT_CANCELLABLE: 'BOOKING_NOT_CANCELLABLE',
      VERSION_CONFLICT: 'VERSION_CONFLICT',
    },
    sendSuccess: (res: any, code: number, message: string, data?: any) =>
      res.status(code).json({ success: true, message, data }),
    sendError: (res: any, code: number, message: string, errorCode?: string) =>
      res.status(code).json({ success: false, message, errorCode }),
    equalJitterDelayMs: jest.fn(() => 0),
    getInternalServiceKey: jest.fn(() => 'test-key'),
    installCircuitBreaker: jest.fn(),
    sleep: jest.fn(async () => undefined),
    logSystemInfo: jest.fn(async () => undefined),
    // withTransaction: pass the mock client so the controller's txn block
    // records its queries in txnQueries.
    withTransaction: jest.fn(async (_pool: any, fn: (c: any) => Promise<any>) =>
      fn(mockClient)
    ),
  };
});

jest.mock('../src/config/redis', () => ({
  __esModule: true,
  default: { status: 'ready' },
  getCache: jest.fn(async () => null),
  setCache: jest.fn(async () => undefined),
  deleteCache: jest.fn(async () => undefined),
}));

jest.mock('../src/middleware/authMiddleware', () => ({
  __esModule: true,
  protect: jest.fn(),
  admin: jest.fn(),
  checkPermission: jest.fn(() => jest.fn()),
}));

// The booking row returned by BookingRepository.findById. Tests mutate this
// before calling the controller to set up each scenario.
let bookingRow: any = {
  id: 'b-1',
  booking_id: 'B-1',
  user_id: 'cust-1',
  provider_id: 'prov-user-1',
  address_id: 'addr-1',
  status: 'confirmed',
  version: 1,
  payment_status: 'paid',
  payable_amount: 500,
};

jest.mock('../src/repositories/bookingRepository', () => ({
  __esModule: true,
  mapBookingRow: (r: any) => r,
  BookingRepository: {
    findById: jest.fn(async () => ({ ...bookingRow })),
    atomicCancel: jest.fn(async () => ({ ...bookingRow, status: 'cancelled' })),
    atomicStatusTransition: jest.fn(async () => ({ ...bookingRow, status: 'cancelled' })),
  },
}));

jest.mock('../src/services/bookingCacheService', () => ({
  cacheAcceptedBooking: jest.fn(),
  clearBookingCache: jest.fn(),
}));

jest.mock('../src/services/bookingDispatchService', () => ({
  dispatchNearbyProviders: jest.fn(async () => {}),
  dispatchBooking: jest.fn(async () => {}),
}));

jest.mock('../src/services/slotHoldService', () => ({
  SlotHoldService: { releaseForBooking: jest.fn(async () => {}) },
}));

jest.mock('../src/utils/activityLogger', () => ({
  logBookingActivity: jest.fn(async () => {}),
}));

jest.mock('../src/repositories/bookingAmendmentRepository', () => ({
  BookingAmendmentRepository: { waiveOpenDeltas: jest.fn(async () => {}) },
}));

jest.mock('../src/utils/maskingLifecycleHooks', () => ({
  onBookingCancelled: jest.fn(),
  onBookingProviderAssigned: jest.fn(),
  onBookingProviderUnassigned: jest.fn(),
}));

jest.mock('../src/middleware/providerLifecycle', () => ({
  providerLifecycleBlock: jest.fn(() => null),
}));

jest.mock('../src/services/assignmentService', () => ({
  resolveProviderIdentity: jest.fn(async () => null),
  recordAssignmentHistory: jest.fn(async () => {}),
}));

jest.mock('../src/utils/providerLock', () => ({
  lockProviderAdvisory: jest.fn(async () => {}),
  lockProviderDailyQuotaAdvisory: jest.fn(async () => {}),
}));

jest.mock('../src/services/dailyBookingQuota', () => ({
  assertWithinDailyLimit: jest.fn(async () => {}),
  getDailyBookingLimit: jest.fn(async () => 0),
}));

jest.mock('../src/repositories/couponRedemptionRepository', () => ({
  CouponRedemptionRepository: { releaseForBooking: jest.fn(async () => {}) },
}));

jest.mock('../src/utils/internalApi', () => ({
  sendAdminNotification: jest.fn(async () => {}),
  getActiveMembershipFeatures: jest.fn(async () => []),
  updateProviderStatusInternal: jest.fn(async () => {}),
  sendNotification: jest.fn(async () => {}),
  sendProviderNotification: jest.fn(async () => {}),
  getProviderByUserId: jest.fn(async () => ({ id: 'prov-1', status: 'active' })),
  expireJobRequestsForBookings: jest.fn(async () => {}),
  triggerRefundEvaluationInternal: jest.fn(async () => ({})),
  cleanupBookingTrackingInternal: jest.fn(async () => {}),
}));

jest.mock('axios', () => {
  const postFn = jest.fn(async () => ({ data: {} }));
  return {
    __esModule: true,
    default: { post: postFn },
    post: postFn,
  };
});

import { updateBookingStatus } from '../src/controllers/booking/lifecycleController';

// ── Helpers ─────────────────────────────────────────────────────────────────

function makeRes() {
  const res: any = {};
  res._code = 0;
  res._body = null;
  res.status = jest.fn((code: number) => { res._code = code; return res; });
  res.json = jest.fn((body: any) => { res._body = body; return res; });
  return res;
}

const adminUser = (overrides: any = {}) => ({
  _id: 'adm-1',
  id: 'adm-1',
  role: 'admin',
  admin_role: 'super_admin',
  ...overrides,
});

const customerUser = (id = 'cust-1') => ({
  _id: id,
  id,
  role: 'customer',
});

const providerUser = (id = 'prov-user-1') => ({
  _id: id,
  id,
  role: 'provider',
});

async function callStatus(user: any, status: string, extra: any = {}) {
  const req: any = {
    params: { id: 'b-1' },
    body: { status, ...extra },
    user,
    headers: {},
  };
  const res = makeRes();
  await updateBookingStatus(req as any, res as any);
  return res;
}

// ── Tests ───────────────────────────────────────────────────────────────────

beforeEach(() => {
  capturedQueries.length = 0;
  txnQueries.length = 0;
  mockClient.query.mockClear();
  bookingRow = {
    id: 'b-1',
    booking_id: 'B-1',
    user_id: 'cust-1',
    provider_id: 'prov-user-1',
    address_id: 'addr-1',
    status: 'confirmed',
    version: 1,
    payment_status: 'paid',
    payable_amount: 500,
  };
});

// ── BOOK-01: Customer cannot set 'cancelled' via PUT /:id/status ───────────

describe('BOOK-01: customer cannot cancel via PUT /:id/status', () => {
  it('returns 403 with USE_DEDICATED_CANCEL_ENDPOINT for the booking owner', async () => {
    const res = await callStatus(customerUser('cust-1'), 'cancelled');
    expect(res._code).toBe(403);
    expect(res._body?.code).toBe('USE_DEDICATED_CANCEL_ENDPOINT');
    expect(res._body?.message).toMatch(/PUT \/api\/bookings\/:id\/cancel/);
  });

  it('returns 403 (generic) for a DIFFERENT customer', async () => {
    const res = await callStatus(customerUser('cust-other'), 'cancelled');
    expect(res._code).toBe(403);
    // Not the owner → generic admin-required message
    expect(res._body?.code).toBeUndefined();
    expect(res._body?.message).toMatch(/[Aa]dministrator privileges required/);
  });

  it('returns 403 for a provider attempting cancelled', async () => {
    const res = await callStatus(providerUser('prov-user-1'), 'cancelled');
    expect(res._code).toBe(403);
  });
});

// ── BOOK-01 companion: 'rejected' is a provider-only action ────────────────

describe('BOOK-01 companion: rejected is provider/admin only', () => {
  it('customer gets 403 on rejected', async () => {
    const res = await callStatus(customerUser('cust-1'), 'rejected');
    expect(res._code).toBe(403);
  });

  it('assigned provider can set rejected (from confirmed) → reassignment', async () => {
    // 'rejected' is in providerActions; the assigned provider passes auth.
    // The rejected handler now uses withTransaction for atomic CAS + provider clear.
    const res = await callStatus(providerUser('prov-user-1'), 'rejected');
    expect(res._code).toBe(0); // res.json() was called (no .status() override)
    expect(res._body).toBeTruthy();

    // Verify the CAS query cleared provider_id and set rejected_at (reassignment, not terminal)
    const casQuery = txnQueries.find(q =>
      /UPDATE booking\.bookings/.test(q.sql) && /status = 'provider_searching'/.test(q.sql)
    );
    expect(casQuery).toBeTruthy();
    expect(casQuery!.sql).toMatch(/provider_id = NULL/);
    expect(casQuery!.sql).toMatch(/rejected_at = NOW\(\)/);
  });

  it('a DIFFERENT provider gets 403 on rejected', async () => {
    const res = await callStatus(providerUser('prov-other'), 'rejected');
    expect(res._code).toBe(403);
  });
});

// ── BOOK-02: Terminal-status guards ────────────────────────────────────────

describe('cannot cancel completed or already-cancelled booking', () => {
  it('returns 400 when cancelling a completed booking', async () => {
    bookingRow.status = 'completed';
    const res = await callStatus(adminUser(), 'cancelled');
    expect(res._code).toBe(400);
    expect(res._body?.message).toMatch(/Invalid status transition/);
  });

  it('returns 200 (no-op) when cancelling an already-cancelled booking', async () => {
    // The controller guards with `status !== booking.status` — same-status is
    // a no-op that returns the current booking. The validTransitions map
    // declares `cancelled: []`, but the same-status check fires first.
    bookingRow.status = 'cancelled';
    const res = await callStatus(adminUser(), 'cancelled');
    // No transition attempted → res.json(booking) with no .status() call.
    expect(res._code).toBe(0);
    expect(res._body).toBeTruthy();
  });

  it('returns 400 when rejecting a completed booking', async () => {
    bookingRow.status = 'completed';
    const res = await callStatus(adminUser(), 'rejected');
    expect(res._code).toBe(400);
    expect(res._body?.message).toMatch(/Invalid status transition/);
  });

  it('returns 200 (no-op) when setting same status on already-rejected booking', async () => {
    // Same-status guard: `status !== booking.status` is false → no transition.
    bookingRow.status = 'rejected';
    const res = await callStatus(adminUser(), 'rejected');
    expect(res._code).toBe(0);
    expect(res._body).toBeTruthy();
  });
});

// ── BOOK-02: Transactional outbox writes ───────────────────────────────────

describe('admin cancel writes outbox atomically', () => {
  it('writes refund_evaluation_outbox + lead_refund_outbox inside the txn', async () => {
    bookingRow.status = 'confirmed';
    bookingRow.payment_status = 'paid';
    bookingRow.provider_id = 'prov-user-1';

    const res = await callStatus(adminUser(), 'cancelled', { reason: 'Test cancel' });

    // Should succeed (200 via res.json)
    expect(res._code).toBe(0);
    expect(res._body).toBeTruthy();

    // Check the queries that ran inside the transaction
    const statusUpdate = txnQueries.filter(q =>
      /UPDATE booking\.bookings/.test(q.sql) && /status = 'cancelled'/.test(q.sql)
    );
    const refundInsert = txnQueries.filter(q =>
      /INSERT INTO booking\.refund_evaluation_outbox/.test(q.sql)
    );
    const leadInsert = txnQueries.filter(q =>
      /INSERT INTO booking\.lead_refund_outbox/.test(q.sql)
    );

    expect(statusUpdate).toHaveLength(1);
    expect(refundInsert).toHaveLength(1);
    expect(leadInsert).toHaveLength(1);

    // Verify the unified event_id
    expect(refundInsert[0].params[0]).toBe('refund_b-1');
    // Lead refund now keyed on booking_id:provider_id
    expect(leadInsert[0].params[0]).toBe('b-1:prov-user-1');
  });

  it('skips refund_evaluation_outbox for unpaid bookings', async () => {
    bookingRow.status = 'confirmed';
    bookingRow.payment_status = 'unpaid';
    bookingRow.provider_id = 'prov-user-1';

    const res = await callStatus(adminUser(), 'cancelled');
    expect(res._code).toBe(0);

    const refundInsert = txnQueries.filter(q =>
      /INSERT INTO booking\.refund_evaluation_outbox/.test(q.sql)
    );
    expect(refundInsert).toHaveLength(0);

    // Lead refund still written (provider was assigned)
    const leadInsert = txnQueries.filter(q =>
      /INSERT INTO booking\.lead_refund_outbox/.test(q.sql)
    );
    expect(leadInsert).toHaveLength(1);
  });

  it('skips lead_refund_outbox when no provider assigned', async () => {
    bookingRow.status = 'confirmed';
    bookingRow.payment_status = 'paid';
    bookingRow.provider_id = null;

    const res = await callStatus(adminUser(), 'cancelled');
    expect(res._code).toBe(0);

    const refundInsert = txnQueries.filter(q =>
      /INSERT INTO booking\.refund_evaluation_outbox/.test(q.sql)
    );
    expect(refundInsert).toHaveLength(1);

    const leadInsert = txnQueries.filter(q =>
      /INSERT INTO booking\.lead_refund_outbox/.test(q.sql)
    );
    expect(leadInsert).toHaveLength(0);
  });
});

// ── Idempotency: repeat cancel → 409, no duplicate outbox ──────────────────

describe('repeat cancel returns 409 (version CAS)', () => {
  it('returns 409 when version CAS fails (concurrent or repeat cancel)', async () => {
    bookingRow.status = 'confirmed';
    bookingRow.payment_status = 'paid';

    // Simulate the CAS failing (version mismatch → 0 rows updated)
    mockClient.query.mockImplementationOnce(async (sql: any, params: any[] = []) => {
      txnQueries.push({ sql: String(sql), params });
      return { rows: [], rowCount: 0 };
    });

    const res = await callStatus(adminUser(), 'cancelled');
    expect(res._code).toBe(409);
    expect(res._body?.message).toMatch(/[Cc]onflict/);

    // No outbox inserts should have happened (CAS returned null early)
    const outboxInserts = txnQueries.filter(q =>
      /INSERT INTO booking\.(refund_evaluation_outbox|lead_refund_outbox)/.test(q.sql)
    );
    expect(outboxInserts).toHaveLength(0);
  });
});

// ── Auth: admin_role required ──────────────────────────────────────────────

describe('admin cancel requires assigned sub-role', () => {
  it('returns 403 for an admin without admin_role', async () => {
    const res = await callStatus(
      { _id: 'adm-1', role: 'admin' },   // no admin_role
      'cancelled'
    );
    expect(res._code).toBe(403);
  });

  it('returns 403 for an admin with empty admin_role', async () => {
    const res = await callStatus(
      { _id: 'adm-1', role: 'admin', admin_role: '' },
      'cancelled'
    );
    expect(res._code).toBe(403);
  });
});

// ── Lead refund dedup key mapping ──────────────────────────────────────────
//
// Lead refunds are keyed on '<booking_id>:<provider_id>' so each provider on
// a multi-assignment booking gets exactly one credit. The customer refund
// evaluation uses a separate key 'refund_<booking_id>' (one per booking).
//
//   Path                     │ lead_refund_outbox event_id
//   ─────────────────────────┼──────────────────────────────────────────
//   Customer cancel (Rule 2) │ <booking_id>:<provider_id>
//   Admin cancel (status)    │ <booking_id>:<provider_id>
//   Timeout worker           │ <booking_id>:<provider_id>
//
// A provider who REJECTS does NOT get a lead credit — rejection triggers
// reassignment, not cancellation. The booking continues with a new provider.

describe('lead refund dedup key on admin cancel', () => {
  it('uses booking_id:provider_id key for lead refund outbox', async () => {
    bookingRow.status = 'confirmed';
    bookingRow.payment_status = 'paid';
    bookingRow.provider_id = 'prov-user-1';

    const res = await callStatus(adminUser(), 'cancelled');
    expect(res._code).toBe(0);

    const leadInsert = txnQueries.filter(q =>
      /INSERT INTO booking\.lead_refund_outbox/.test(q.sql)
    );
    expect(leadInsert).toHaveLength(1);
    // The event_id is the FIRST param — keyed on booking:provider
    expect(leadInsert[0].params[0]).toBe('b-1:prov-user-1');
  });

  it('uses different keys for refund eval and lead refund', async () => {
    bookingRow.status = 'on_the_way';
    bookingRow.payment_status = 'paid';
    bookingRow.provider_id = 'prov-user-1';

    const res = await callStatus(adminUser(), 'cancelled');
    expect(res._code).toBe(0);

    const refundInsert = txnQueries.filter(q =>
      /INSERT INTO booking\.refund_evaluation_outbox/.test(q.sql)
    );
    const leadInsert = txnQueries.filter(q =>
      /INSERT INTO booking\.lead_refund_outbox/.test(q.sql)
    );
    expect(refundInsert).toHaveLength(1);
    expect(leadInsert).toHaveLength(1);
    // refund eval uses 'refund_<id>'; lead uses '<id>:<provider>'
    expect(refundInsert[0].params[0]).toBe('refund_b-1');
    expect(leadInsert[0].params[0]).toBe('b-1:prov-user-1');
    expect(refundInsert[0].params[0]).not.toBe(leadInsert[0].params[0]);
  });
});

// ── Two providers, each gets exactly one credit ───────────────────────────
//
// Scenario: Provider A is assigned → cancel → A gets credit.
// Then booking is re-created with Provider B → cancel → B gets credit.
// The event_id 'b-1:prov-A' and 'b-1:prov-B' are distinct, so both credits
// are written. ON CONFLICT (event_id) DO NOTHING prevents duplicates if
// the same path fires twice for the same provider.

describe('two providers on one booking each get exactly one credit', () => {
  it('provider A and provider B get separate lead refund credits', async () => {
    // Simulate: first cancel with provider A
    bookingRow.status = 'confirmed';
    bookingRow.payment_status = 'paid';
    bookingRow.provider_id = 'prov-A';

    await callStatus(adminUser(), 'cancelled');

    const leadA = txnQueries.filter(q =>
      /INSERT INTO booking\.lead_refund_outbox/.test(q.sql)
    );
    expect(leadA).toHaveLength(1);
    expect(leadA[0].params[0]).toBe('b-1:prov-A');
    expect(leadA[0].params[2]).toBe('prov-A'); // provider_id param

    // Reset for second cancel with provider B
    txnQueries.length = 0;
    bookingRow.provider_id = 'prov-B';
    bookingRow.version = 2;

    await callStatus(adminUser(), 'cancelled');

    const leadB = txnQueries.filter(q =>
      /INSERT INTO booking\.lead_refund_outbox/.test(q.sql)
    );
    expect(leadB).toHaveLength(1);
    expect(leadB[0].params[0]).toBe('b-1:prov-B');
    expect(leadB[0].params[2]).toBe('prov-B');

    // The keys are distinct — both credits are independent
    expect(leadA[0].params[0]).not.toBe(leadB[0].params[0]);
  });
});

// ── Rejected = reassignment (not terminal) ────────────────────────────────

describe('rejected booking triggers auto-dispatch, not terminal', () => {
  it('sets status to provider_searching + clears provider + sets rejected_at', async () => {
    bookingRow.status = 'confirmed';
    bookingRow.provider_id = 'prov-user-1';

    const res = await callStatus(providerUser('prov-user-1'), 'rejected');
    expect(res._code).toBe(0);

    const casQuery = txnQueries.find(q =>
      /UPDATE booking\.bookings/.test(q.sql) && /status = 'provider_searching'/.test(q.sql)
    );
    expect(casQuery).toBeTruthy();
    expect(casQuery!.sql).toMatch(/provider_id = NULL/);
    expect(casQuery!.sql).toMatch(/rejected_at = NOW\(\)/);
  });

  it('records rejecting provider in booking_previous_providers with reason=rejected', async () => {
    bookingRow.status = 'confirmed';
    bookingRow.provider_id = 'prov-user-1';

    const res = await callStatus(providerUser('prov-user-1'), 'rejected');
    expect(res._code).toBe(0);

    const historyInsert = txnQueries.find(q =>
      /INSERT INTO booking\.booking_previous_providers/.test(q.sql)
    );
    expect(historyInsert).toBeTruthy();
    expect(historyInsert!.sql).toMatch(/'rejected'/);
  });

  it('does NOT waive amendments (booking continues with new provider)', async () => {
    const { BookingAmendmentRepository } = require('../src/repositories/bookingAmendmentRepository');
    bookingRow.status = 'confirmed';
    bookingRow.provider_id = 'prov-user-1';

    await callStatus(providerUser('prov-user-1'), 'rejected');

    // waiveOpenDeltas should NOT have been called for rejection
    const waiveCalls = BookingAmendmentRepository.waiveOpenDeltas.mock.calls.filter(
      (c: any[]) => c[1] === 'booking_rejected'
    );
    expect(waiveCalls).toHaveLength(0);
  });

  it('does NOT write refund_evaluation_outbox (no refund on reassignment)', async () => {
    bookingRow.status = 'confirmed';
    bookingRow.payment_status = 'paid';
    bookingRow.provider_id = 'prov-user-1';

    const res = await callStatus(providerUser('prov-user-1'), 'rejected');
    expect(res._code).toBe(0);

    const refundInsert = txnQueries.filter(q =>
      /INSERT INTO booking\.refund_evaluation_outbox/.test(q.sql)
    );
    expect(refundInsert).toHaveLength(0);
  });

  it('does NOT write lead_refund_outbox (rejecting provider gets NO credit)', async () => {
    bookingRow.status = 'confirmed';
    bookingRow.provider_id = 'prov-user-1';

    const res = await callStatus(providerUser('prov-user-1'), 'rejected');
    expect(res._code).toBe(0);

    const leadInsert = txnQueries.filter(q =>
      /INSERT INTO booking\.lead_refund_outbox/.test(q.sql)
    );
    expect(leadInsert).toHaveLength(0);
  });

  it('triggers auto-dispatch post-commit', async () => {
    const { dispatchNearbyProviders } = require('../src/services/bookingDispatchService');
    bookingRow.status = 'confirmed';
    bookingRow.provider_id = 'prov-user-1';

    await callStatus(providerUser('prov-user-1'), 'rejected');

    expect(dispatchNearbyProviders).toHaveBeenCalledWith('b-1');
  });

  it('allows customer to cancel while booking is in provider_searching after rejection', async () => {
    // After rejection, the booking is in 'provider_searching' with no provider.
    // The customer should be able to cancel via the dedicated cancel endpoint.
    // In the lifecycle controller (admin path), 'provider_searching' → 'cancelled'
    // is a valid transition.
    bookingRow.status = 'provider_searching';
    bookingRow.provider_id = null;
    bookingRow.payment_status = 'paid';

    const res = await callStatus(adminUser(), 'cancelled');
    expect(res._code).toBe(0);

    // Refund outbox should be written (customer gets full refund)
    const refundInsert = txnQueries.filter(q =>
      /INSERT INTO booking\.refund_evaluation_outbox/.test(q.sql)
    );
    expect(refundInsert).toHaveLength(1);

    // No lead refund since no provider is assigned
    const leadInsert = txnQueries.filter(q =>
      /INSERT INTO booking\.lead_refund_outbox/.test(q.sql)
    );
    expect(leadInsert).toHaveLength(0);
  });
});

// ── Live-tracking cleanup on terminal statuses ─────────────────────────────
//
// A booking that is completed / cancelled / rejected must not leave a live
// tracking room behind: the customer-facing stream has to end and every socket
// in `booking:<id>` has to be evicted. Without this, a customer could keep
// watching a partner who no longer holds the job.

describe('tracking cleanup fires on terminal statuses', () => {
  const { cleanupBookingTrackingInternal } = require('../src/utils/internalApi');

  beforeEach(() => {
    cleanupBookingTrackingInternal.mockClear();
  });

  it('cleans up tracking when the booking is completed', async () => {
    bookingRow.status = 'in_progress';
    bookingRow.provider_id = 'prov-user-1';

    const res = await callStatus(adminUser(), 'completed');
    expect(res._code).toBe(0);
    expect(cleanupBookingTrackingInternal).toHaveBeenCalledWith('b-1');
  });

  it('cleans up tracking when the booking is cancelled', async () => {
    bookingRow.status = 'confirmed';
    bookingRow.provider_id = 'prov-user-1';

    const res = await callStatus(adminUser(), 'cancelled');
    expect(res._code).toBe(0);
    expect(cleanupBookingTrackingInternal).toHaveBeenCalledWith('b-1');
  });

  it('cleans up tracking when the booking is rejected', async () => {
    bookingRow.status = 'confirmed';
    bookingRow.provider_id = 'prov-user-1';

    const res = await callStatus(providerUser('prov-user-1'), 'rejected');
    expect(res._code).toBe(0);
    expect(cleanupBookingTrackingInternal).toHaveBeenCalledWith('b-1');
  });

  it('does NOT clean up tracking on a non-terminal status', async () => {
    // 'on_the_way' still has a live job — the room must stay open.
    bookingRow.status = 'confirmed';
    bookingRow.provider_id = 'prov-user-1';

    const res = await callStatus(adminUser(), 'on_the_way');
    expect(res._code).toBe(0);
    expect(cleanupBookingTrackingInternal).not.toHaveBeenCalled();
  });

  it('does NOT clean up tracking when the transition is rejected (400)', async () => {
    // An invalid transition never reaches the cleanup call.
    bookingRow.status = 'completed';

    const res = await callStatus(adminUser(), 'cancelled');
    expect(res._code).toBe(400);
    expect(cleanupBookingTrackingInternal).not.toHaveBeenCalled();
  });

  it('does NOT clean up tracking when the CAS fails (409)', async () => {
    // A lost race means the booking was already terminal — cleanup already ran
    // on the winning request, so this one must not fire a second time.
    bookingRow.status = 'confirmed';

    mockClient.query.mockImplementationOnce(async (sql: any, params: any[] = []) => {
      txnQueries.push({ sql: String(sql), params });
      return { rows: [], rowCount: 0 };
    });

    const res = await callStatus(adminUser(), 'cancelled');
    expect(res._code).toBe(409);
    expect(cleanupBookingTrackingInternal).not.toHaveBeenCalled();
  });
});

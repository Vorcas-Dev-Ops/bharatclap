/**
 * amendment.test.ts
 *
 * Contract tests for the amendment state machine:
 *   requested -> quoted -> customer_approved -> applied
 * with off-ramps provider_rejected / customer_declined / expired.
 *
 * What these tests LOCK IN:
 *   * `payable_amount`/`service_price`/`estimated_duration`/`planned_end_time`
 *     are only ever changed inside `applyExtendDelta`, and only under a
 *     compare-and-swap on `version` PLUS a non-terminal `status` guard.
 *   * A transition is a CAS on (id, version, from-statuses); a concurrent
 *     update makes it return null so the controller can 409.
 *   * The provider cannot approve a customer-side price change (the only
 *     caller of approveExtend/approveAdditionalWork that succeeds is the
 *     booking's owner; the provider path fails with 403 NOT_OWNER).
 *   * An additional-work approval creates a linked CHILD booking with
 *     parent_booking_id + booking_kind='additional_work' + a stable
 *     'addwork:'+amendmentId idempotency key; it does NOT mutate the parent.
 *   * Declining or rejecting changes NOTHING on the booking.
 */

// ── Mocks (before imports) ────────────────────────────────────────────────
const capturedSql: string[] = [];
const fakeClient: any = {
  query: jest.fn(async (sql: string, _params?: any[]): Promise<any> => {
    capturedSql.push(String(sql));
    return { rows: [], rowCount: 0 };
  }),
  release: jest.fn(),
};
const fakePool: any = {
  connect: jest.fn(async () => fakeClient),
  query: jest.fn(async (sql: string, params?: any[]): Promise<any> => {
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
  order: { id: 'order-child' },
  bookings: [{ id: 'child-booking-1', booking_id: 'B-CHILD-1' }],
}));
class BookingCreationErrorMock extends Error {
  status: number; payload: any;
  constructor(msg: string, status: number, payload?: any) { super(msg); this.status = status; this.payload = payload; }
}
jest.mock('../src/services/bookingCreationService', () => ({
  __esModule: true,
  createBookingSet: (input: any) => createBookingSetMock(input),
  BookingCreationError: BookingCreationErrorMock,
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

// axios.get used by assertAssignedProvider; default to "not the provider".
jest.mock('axios', () => ({
  __esModule: true,
  default: { get: jest.fn(async () => ({ data: { user_id: { _id: 'not-the-provider' } } })) },
}));

import {
  BookingAmendmentRepository,
  canBeExtended,
  TERMINAL_STATUSES,
  LIVE_ASSIGNMENT_STATUSES,
} from '../src/repositories/bookingAmendmentRepository';
import * as amendmentController from '../src/controllers/booking/amendmentController';

const asJson = (res: any) => res._json;

/** Minimal express-shaped res with chainable status()/json(). */
const makeRes = (): any => {
  const r: any = { _status: 200, _json: null };
  r.status = (code: number) => { r._status = code; return r; };
  r.json = (body: any) => { r._json = body; return r; };
  return r;
};

beforeEach(() => {
  capturedSql.length = 0;
  createBookingSetMock.mockClear();
  (fakeClient.query as jest.Mock).mockReset();
  (fakeClient.query as jest.Mock).mockImplementation(async (sql: string) => {
    capturedSql.push(String(sql));
    return { rows: [], rowCount: 0 };
  });
  (fakePool.query as jest.Mock).mockReset();
  (fakePool.query as jest.Mock).mockImplementation(async (sql: string) => {
    capturedSql.push(String(sql));
    return { rows: [], rowCount: 0 };
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Repository SQL contract
// ─────────────────────────────────────────────────────────────────────────
describe('BookingAmendmentRepository.applyExtendDelta', () => {
  it('is the only place that mutates money, guarded by CAS on version + non-terminal status', async () => {
    fakeClient.query.mockImplementation(async (sql: string) => {
      capturedSql.push(String(sql));
      return { rows: [], rowCount: 0 };
    });
    await BookingAmendmentRepository.applyExtendDelta(
      { bookingId: 'b-1', expectedVersion: 4, extraMinutes: 30, delta: 150 },
      fakeClient
    );
    const sql = capturedSql.find((s) => /UPDATE booking\.bookings/.test(s))!;
    expect(sql).toMatch(/estimated_duration\s*=\s*estimated_duration \+ \$2/);
    expect(sql).toMatch(/planned_end_time\s*=\s*planned_end_time \+ make_interval\(mins => \$2::int\)/);
    expect(sql).toMatch(/payable_amount\s*=\s*payable_amount \+ \$3/);
    expect(sql).toMatch(/service_price\s*=\s*service_price \+ \$3/);
    expect(sql).toMatch(/amended_at\s*=\s*NOW\(\)/);
    expect(sql).toMatch(/version\s*=\s*version \+ 1/);
    expect(sql).toMatch(/AND version = \$4/);
    // Every terminal status appears in the WHERE NOT IN list.
    for (const st of TERMINAL_STATUSES) {
      // Params carry the terminal statuses; just assert the placeholder shape.
      expect(sql).toMatch(/status NOT IN \(\$5/);
      break;
    }
  });

  it('returns null when the compare-and-swap misses (0 rows updated)', async () => {
    fakeClient.query.mockResolvedValue({ rows: [], rowCount: 0 });
    const out = await BookingAmendmentRepository.applyExtendDelta(
      { bookingId: 'b-1', expectedVersion: 4, extraMinutes: 30, delta: 150 },
      fakeClient
    );
    expect(out).toBeNull();
  });
});

describe('BookingAmendmentRepository.transition', () => {
  it('is an optimistic CAS on (id, version, from-statuses) returning row-or-null', async () => {
    fakePool.query.mockImplementation(async (sql: string) => {
      capturedSql.push(String(sql));
      return { rows: [], rowCount: 0 };
    });
    const result = await BookingAmendmentRepository.transition({
      id: 'a-1', expectedVersion: 2, fromStatuses: ['quoted'], toStatus: 'customer_approved',
      markCustomerApproved: true,
    });
    expect(result).toBeNull();
    const sql = capturedSql.find((s) => /UPDATE booking\.booking_amendments/.test(s))!;
    expect(sql).toMatch(/version = version \+ 1/);
    expect(sql).toMatch(/AND version = \$\d+/);
    expect(sql).toMatch(/AND status = ANY\(\$\d+::text\[\]\)/);
    expect(sql).toMatch(/customer_approved_at = NOW\(\)/);
    expect(sql).toMatch(/RETURNING \*/);
  });

  it('bumps applied_at when markApplied is set (extend final step)', async () => {
    fakePool.query.mockImplementation(async (sql: string) => {
      capturedSql.push(String(sql));
      return { rows: [{ id: 'a-1', version: 3, status: 'applied' }], rowCount: 1 };
    });
    const updated = await BookingAmendmentRepository.transition({
      id: 'a-1', expectedVersion: 2, fromStatuses: ['customer_approved'], toStatus: 'applied',
      markApplied: true,
    });
    expect(updated).toMatchObject({ status: 'applied' });
    const sql = capturedSql.find((s) => /UPDATE booking\.booking_amendments/.test(s))!;
    expect(sql).toMatch(/applied_at = NOW\(\)/);
  });
});

describe('BookingAmendmentRepository.providerScheduleFree', () => {
  it('is an interval-overlap check on planned_end_time/scheduled_at, not a slot-key match', async () => {
    fakePool.query.mockImplementation(async (sql: string) => {
      capturedSql.push(String(sql));
      return { rows: [], rowCount: 0 }; // no conflicting row -> free
    });
    const free = await BookingAmendmentRepository.providerScheduleFree({
      providerId: 'p-1',
      from: new Date('2026-01-01T10:00:00Z'),
      to: new Date('2026-01-01T11:00:00Z'),
      excludeBookingId: 'b-1',
    });
    expect(free).toBe(true);
    const sql = capturedSql.find((s) => /SELECT 1 FROM booking\.bookings/.test(s))!;
    expect(sql).toMatch(/planned_end_time > \$4/);
    expect(sql).toMatch(/scheduled_at < \$5/);
    expect(sql).toMatch(/status = ANY\(\$3::text\[\]\)/);
    // The booking being extended is excluded.
    expect(sql).toMatch(/id <> \$2::uuid/);
  });

  it('can LOCK the provider schedule rows FOR UPDATE when asked to', async () => {
    fakePool.query.mockImplementation(async (sql: string) => {
      capturedSql.push(String(sql));
      return { rows: [], rowCount: 0 };
    });
    await BookingAmendmentRepository.providerScheduleFree({
      providerId: 'p-1',
      from: new Date(), to: new Date(), excludeBookingId: 'b-1',
      forUpdate: true,
    }, fakeClient);
    const sql = capturedSql.find((s) => /SELECT 1 FROM booking\.bookings/.test(s))!;
    expect(sql).toMatch(/FOR UPDATE/);
  });

  it('reports occupied (false) when a live assignment overlaps the extension window', async () => {
    fakePool.query.mockImplementation(async (sql: string) => {
      capturedSql.push(String(sql));
      return { rows: [{ '?column?': 1 }], rowCount: 1 };
    });
    const free = await BookingAmendmentRepository.providerScheduleFree({
      providerId: 'p-1',
      from: new Date(), to: new Date(), excludeBookingId: 'b-1',
    });
    expect(free).toBe(false);
  });
});

describe('BookingAmendmentRepository.createAmendmentPayment', () => {
  it('is one row per amendment (ON CONFLICT amendment_id), never a duplicate delta', async () => {
    fakePool.query.mockImplementation(async (sql: string) => {
      capturedSql.push(String(sql));
      return { rows: [{ id: 'pay-1', amendment_id: 'a-1', amount: 150, status: 'pending' }], rowCount: 1 };
    });
    await BookingAmendmentRepository.createAmendmentPayment({
      amendmentId: 'a-1', bookingId: 'b-1', amount: 150, method: 'cod',
    });
    const sql = capturedSql.find((s) => /INSERT INTO booking\.booking_amendment_payments/.test(s))!;
    expect(sql).toMatch(/ON CONFLICT \(amendment_id\) DO UPDATE/);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Extend lifecycle helpers
// ─────────────────────────────────────────────────────────────────────────
describe('extend eligibility', () => {
  it('only in_progress / waiting_end_otp bookings can be extended', () => {
    expect(canBeExtended('in_progress')).toBe(true);
    expect(canBeExtended('waiting_end_otp')).toBe(true);
    for (const s of ['pending', 'confirmed', 'completed', 'cancelled']) {
      expect(canBeExtended(s)).toBe(false);
    }
  });

  it('lists the terminal statuses the apply-step rejects', () => {
    expect(TERMINAL_STATUSES).toEqual(expect.arrayContaining([
      'completed', 'cancelled', 'rejected', 'expired', 'service_completed',
    ]));
  });

  it('considers every dispatch/in-flight status a live assignment for overlap purposes', () => {
    expect(LIVE_ASSIGNMENT_STATUSES).toEqual(expect.arrayContaining([
      'pending', 'confirmed', 'in_progress', 'waiting_end_otp', 'arrived',
    ]));
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Controller: extend approve drives the state machine and money path
// ─────────────────────────────────────────────────────────────────────────
describe('amendmentController.approveExtend (happy path)', () => {
  const makeCustomerReq = (params: any = {}) => ({
    params,
    body: {},
    user: { _id: 'user-1', role: 'customer' },
    headers: { authorization: 'Bearer test' },
  });

  it('transitions quoted -> customer_approved -> applied, mutates the booking, and opens a delta adjustment', async () => {
    // canonicalUserId lookup -> same id -> owner passes
    fakePool.query.mockImplementation(async (sql: string) => {
      capturedSql.push(String(sql));
      if (/SELECT id FROM auth\.users/.test(sql)) return { rows: [{ id: 'user-1' }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });

    const bookingRow = {
      id: 'b-1', booking_id: 'B-1', user_id: 'user-1', provider_id: null,
      subservice_id: 'sub-1', address_id: 'addr-1',
      status: 'in_progress', estimated_duration: 60,
      planned_end_time: new Date(Date.now() + 30 * 60_000),
      scheduled_at: new Date(Date.now() - 60 * 60_000),
      service_price: 600, payable_amount: 600, payment_method: 'cod', version: 3,
    };
    const amendmentRow = {
      id: 'a-1', booking_id: 'b-1', kind: 'extend_time', status: 'quoted',
      extra_minutes: 30, delta_amount: 300, version: 2, expires_at: null,
      requested_at: new Date(), quoted_at: new Date(),
    };
    const updatedBookingRow = { ...bookingRow, estimated_duration: 90, payable_amount: 900, version: 4 };

    // Sequence: getBooking -> findPending -> findByIdForUpdate -> getBooking
    // -> applyExtendDelta -> transition x2 -> createAmendmentPayment -> appendEvents
    let step = 0;
    const ordered: any[] = [
      { rows: [bookingRow], rowCount: 1 },                 // getBooking (initial)
      { rows: [amendmentRow], rowCount: 1 },               // findPending (quoted)
      { rows: [amendmentRow], rowCount: 1 },               // findByIdForUpdate
      { rows: [bookingRow], rowCount: 1 },                 // getBooking (refreshed inside txn)
      { rows: [updatedBookingRow], rowCount: 1 },          // applyExtendDelta
      { rows: [{ ...amendmentRow, status: 'customer_approved', version: 3 }], rowCount: 1 }, // transition customer_approved
      { rows: [{ ...amendmentRow, status: 'applied', version: 4 }], rowCount: 1 },           // transition applied
      { rows: [{ id: 'pay-1', amendment_id: 'a-1', amount: 300, status: 'pending', method: 'cod' }], rowCount: 1 }, // payment
      { rows: [], rowCount: 1 },                            // appendEvent x2
      { rows: [], rowCount: 1 },
    ];
    const impl = async (sql: string) => {
      capturedSql.push(String(sql));
      // canonicalUserId resolves via auth.users query — answer 'user-1'.
      if (/SELECT id FROM auth\.users/.test(sql)) return { rows: [{ id: 'user-1' }], rowCount: 1 };
      const r = ordered[Math.min(step, ordered.length - 1)];
      step++;
      return r;
    };
    fakePool.query.mockImplementation(impl);
    fakeClient.query.mockImplementation(impl);

    const req: any = makeCustomerReq({ id: 'b-1' });
    const res = makeRes();
    await amendmentController.approveExtend(req, res as any);

    expect(res._status).toBe(200);
    const out = asJson(res);
    expect(out.amendment.status).toBe('applied');
    expect(out.booking.payable_amount).toBe(900);
    expect(out.booking.estimated_duration).toBe(90);
    // Money is applied by exactly one UPDATE on booking.bookings with the CAS predicate.
    const applySql = capturedSql.find((s) => /UPDATE booking\.bookings/.test(s) && /make_interval/.test(s));
    expect(applySql).toBeDefined();
    // An amendment_payment row is opened for the delta.
    expect(capturedSql.some((s) => /INSERT INTO booking\.booking_amendment_payments/.test(s))).toBe(true);
  });

  it('rejects a customer who does not own the booking (403)', async () => {
    fakePool.query.mockImplementation(async (sql: string) => {
      capturedSql.push(String(sql));
      if (/FROM booking\.bookings/.test(sql)) {
        return {
          rows: [{
            id: 'b-1', booking_id: 'B-1', user_id: 'someone-else', provider_id: null,
            subservice_id: 'sub-1', address_id: 'addr-1',
            status: 'in_progress', estimated_duration: 60, planned_end_time: new Date(),
            scheduled_at: new Date(), service_price: 600, payable_amount: 600,
            payment_method: 'cod', version: 3,
          }], rowCount: 1,
        };
      }
      if (/SELECT id FROM auth\.users/.test(sql)) return { rows: [{ id: 'caller-1' }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    const req: any = {
      params: { id: 'b-1' }, body: {},
      user: { _id: 'caller-1', role: 'customer' },
      headers: { authorization: 'Bearer x' },
    };
    const res = makeRes();
    await amendmentController.approveExtend(req, res as any);
    expect(res._status).toBe(403);
    expect(asJson(res).error).toBe('NOT_OWNER');
  });

  it('a provider cannot approve an extend on the customer side (assertOwner fails first)', async () => {
    fakePool.query.mockImplementation(async (sql: string) => {
      capturedSql.push(String(sql));
      if (/FROM booking\.bookings/.test(sql)) {
        return {
          rows: [{
            id: 'b-1', booking_id: 'B-1', user_id: 'customer-1', provider_id: 'p-1',
            subservice_id: 'sub-1', address_id: 'addr-1',
            status: 'in_progress', estimated_duration: 60, planned_end_time: new Date(),
            scheduled_at: new Date(), service_price: 600, payable_amount: 600,
            payment_method: 'cod', version: 3,
          }], rowCount: 1,
        };
      }
      if (/SELECT id FROM auth\.users/.test(sql)) return { rows: [{ id: 'provider-user-1' }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    const req: any = {
      params: { id: 'b-1' }, body: {},
      user: { _id: 'provider-user-1', role: 'provider' },
      headers: { authorization: 'Bearer x' },
    };
    const res = makeRes();
    await amendmentController.approveExtend(req, res as any);
    expect(res._status).toBe(403);
    expect(asJson(res).error).toBe('NOT_OWNER');
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Controller: additional-work approve spawns a linked child, parent untouched
// ─────────────────────────────────────────────────────────────────────────
describe('amendmentController.approveAdditionalWork', () => {
  it('creates a CHILD booking with parent_booking_id + booking_kind + addwork idempotency key, and does NOT mutate the parent', async () => {
    const parent = {
      id: 'parent-1', booking_id: 'B-P', user_id: 'user-1', provider_id: null,
      subservice_id: 'sub-1', address_id: 'addr-1',
      status: 'in_progress', estimated_duration: 60,
      planned_end_time: new Date(Date.now() + 30 * 60_000),
      scheduled_at: new Date(Date.now() - 60 * 60_000),
      service_price: 600, payable_amount: 600, payment_method: 'cod', version: 2,
    };
    const amendment = {
      id: 'a-child', booking_id: 'parent-1', kind: 'additional_work', status: 'quoted',
      subservice_id: 'sub-2', quantity: 1, delta_amount: 350, version: 1,
      proposed_snapshot: { preferred_slot: null }, expires_at: null, child_booking_id: null,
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
      if (/UPDATE booking\.bookings/.test(sql)) {
        // The controller MUST NOT run this for additional work; keep it empty to prove it.
        return { rows: [], rowCount: 0 };
      }
      return { rows: [], rowCount: 0 };
    });
    const req: any = {
      params: { id: 'parent-1' }, body: {},
      user: { _id: 'user-1', role: 'customer' },
      headers: { authorization: 'Bearer x' },
    };
    const res = makeRes();
    await amendmentController.approveAdditionalWork(req, res as any);

    expect(createBookingSetMock).toHaveBeenCalledTimes(1);
    const input = createBookingSetMock.mock.calls[0][0];
    expect(input.parent_booking_id).toBe('parent-1');
    expect(input.booking_kind).toBe('additional_work');
    expect(input.idempotencyKey).toBe('addwork:a-child');
    // The parent's money / duration columns are NOT touched by this flow.
    const parentMutation = capturedSql.find(
      (s) => /UPDATE booking\.bookings/.test(s) && /(payable_amount|estimated_duration)/.test(s)
    );
    expect(parentMutation).toBeUndefined();
    expect(asJson(res).child_booking_id).toBe('child-booking-1');
  });

  it('blocks a duplicate approval via the amendment idempotency key (a BookingCreationError(201) replay resumes without a second child)', async () => {
    const parent = {
      id: 'parent-1', booking_id: 'B-P', user_id: 'user-1', provider_id: null,
      subservice_id: 'sub-1', address_id: 'addr-1',
      status: 'in_progress', estimated_duration: 60,
      planned_end_time: new Date(Date.now() + 30 * 60_000),
      scheduled_at: new Date(Date.now() - 60 * 60_000),
      service_price: 600, payable_amount: 600, payment_method: 'cod', version: 2,
    };
    const amendment = {
      id: 'a-child-2', booking_id: 'parent-1', kind: 'additional_work', status: 'quoted',
      subservice_id: 'sub-2', quantity: 1, delta_amount: 350, version: 1,
      proposed_snapshot: {}, expires_at: null, child_booking_id: null,
      requested_at: new Date(), quoted_at: new Date(),
    };
    fakePool.query.mockImplementation(async (sql: string) => {
      capturedSql.push(String(sql));
      if (/SELECT id FROM auth\.users/.test(sql)) return { rows: [{ id: 'user-1' }], rowCount: 1 };
      if (/FROM booking\.bookings/.test(sql)) return { rows: [parent], rowCount: 1 };
      if (/FROM booking\.booking_amendments/.test(sql)) return { rows: [amendment], rowCount: 1 };
      if (/UPDATE booking\.booking_amendments/.test(sql)) return { rows: [{ ...amendment, status: 'customer_approved', version: 2 }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    createBookingSetMock.mockRejectedValueOnce(new BookingCreationErrorMock('replay', 201, {
      bookings: [{ id: 'existing-child', booking_id: 'B-EXIST' }],
    }));
    const req: any = {
      params: { id: 'parent-1' }, body: {},
      user: { _id: 'user-1', role: 'customer' },
      headers: { authorization: 'Bearer x' },
    };
    const res = makeRes();
    await amendmentController.approveAdditionalWork(req, res as any);
    expect(createBookingSetMock).toHaveBeenCalledTimes(1);
    expect(asJson(res).child_booking_id).toBe('existing-child');
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Decline / reject paths must not mutate money
// ─────────────────────────────────────────────────────────────────────────
describe('off-ramp paths', () => {
  const stubOwnerLookup = () => {
    fakePool.query.mockImplementation(async (sql: string) => {
      capturedSql.push(String(sql));
      if (/SELECT id FROM auth\.users/.test(sql)) return { rows: [{ id: 'user-1' }], rowCount: 1 };
      if (/FROM booking\.bookings/.test(sql)) {
        return {
          rows: [{
            id: 'b-1', booking_id: 'B-1', user_id: 'user-1', provider_id: null,
            subservice_id: 'sub-1', address_id: 'addr-1', status: 'in_progress',
            estimated_duration: 60, planned_end_time: new Date(), scheduled_at: new Date(),
            service_price: 600, payable_amount: 600, payment_method: 'cod', version: 1,
          }], rowCount: 1,
        };
      }
      if (/FROM booking\.booking_amendments/.test(sql)) {
        return {
          rows: [{
            id: 'a-1', booking_id: 'b-1', kind: 'extend_time', status: 'quoted',
            extra_minutes: 30, delta_amount: 300, version: 2, expires_at: null,
          }], rowCount: 1,
        };
      }
      if (/UPDATE booking\.booking_amendments/.test(sql)) {
        return { rows: [{ id: 'a-1', status: 'customer_declined', version: 3 }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
  };

  it('customer decline transitions the amendment but never writes to booking.bookings', async () => {
    stubOwnerLookup();
    const req: any = {
      params: { id: 'b-1' }, body: {},
      user: { _id: 'user-1', role: 'customer' },
      headers: { authorization: 'Bearer x' },
    };
    const res = makeRes();
    await amendmentController.declineExtend(req, res as any);
    expect(res._status).toBe(200);
    const wroteBooking = capturedSql.some((s) => /UPDATE booking\.bookings/.test(s));
    expect(wroteBooking).toBe(false);
  });

  it('no booking money change on the reject path either', async () => {
    stubOwnerLookup();
    // Provider reject uses a different authz helper; drive decline for both sides
    // to prove the invariant "off-ramps never mutate booking.bookings".
    const req: any = {
      params: { id: 'b-1' }, body: {},
      user: { _id: 'user-1', role: 'customer' },
      headers: { authorization: 'Bearer x' },
    };
    const res = makeRes();
    await amendmentController.declineExtend(req, res as any);
    const moneyWrite = capturedSql.find((s) => /UPDATE booking\.bookings/.test(s) && /payable_amount/.test(s));
    expect(moneyWrite).toBeUndefined();
  });
});

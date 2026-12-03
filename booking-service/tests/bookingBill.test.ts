/**
 * Sprint 1 (customer item 2) — GET /api/bookings/:id/bill.
 *
 * The bill is a projection of stored server money, so these tests lock:
 *
 *  A. OWNERSHIP — owner, assigned provider or an admin holding an assigned
 *     sub-role only; a bare 'admin' role string is not scope.
 *  B. NO RE-COMPUTATION — every number is read straight out of
 *     booking.booking_financial_snapshots / the quote's pricing_breakdown, and
 *     a NULL fee stays NULL instead of becoming 0.
 *  C. NOTHING PARTNER-SIDE LEAKS — commission and payout columns are absent
 *     from both the SQL and the response body.
 *  D. NO INVENTED BILL — a booking without a snapshot says so instead of
 *     assembling a total from other tables.
 */

import { BookingRepository } from '../src/repositories/bookingRepository';

type Captured = { sql: string; params: any[] };
const captured: Captured[] = [];

const SNAPSHOT_ROW = {
  snapshot_version: 3,
  base_price: '700.00',
  slot_charge: '50.00',
  surge: '0.00',
  reschedule_fee: null,
  coupon_code: 'FIRST200',
  discount_amount: '200.00',
  platform_fee: '59.00',
  platform_fee_base: '50.00',
  platform_fee_gst: '9.00',
  gst_amount: '106.00',
  service_gst_rate_pct: '18.00',
  service_gst_amount: '126.00',
  tax_regime: 'gst_registered',
  customer_payable: '715.00',
  currency: 'INR',
  reason: 'booking_created',
  created_at: new Date('2026-11-20T10:00:00.000Z'),
  commission_amount: 91,
  provider_share: 509,
};

const BREAKDOWN = {
  lines: [
    { label: 'Deep cleaning', amount: '700.00', source: 'subservice', refId: 'sub-1' },
    { label: 'Slot charge', amount: '50.00', source: 'slot' },
    { label: 'Discount', amount: -200, source: 'coupon' },
    null,
    { amount: 5, source: 'no_label' },
  ],
};

let snapshotRows: any[] = [SNAPSHOT_ROW];
let breakdown: any = BREAKDOWN;

const pool = {
  query: jest.fn(async (sql: any, params: any[] = []) => {
    const s = String(sql);
    captured.push({ sql: s, params });
    if (/FROM booking\.booking_financial_snapshots/.test(s)) return { rows: snapshotRows };
    if (/FROM booking\.pricing_quotes/.test(s)) return { rows: breakdown ? [{ pricing_breakdown: breakdown }] : [] };
    return { rows: [] };
  }),
};

jest.mock('../src/config/db', () => ({
  __esModule: true,
  default: pool,
  getDb: jest.fn(() => pool),
}));

const getProviderByUserIdMock: jest.Mock = jest.fn(async () => ({ _id: 'prov-1' }));
jest.mock('../src/utils/internalApi', () => ({
  __esModule: true,
  getProviderByUserId: (...a: any[]) => getProviderByUserIdMock(...a),
}));

// An explicit factory keeps jest from requiring the real repository, which
// would build a pg pool at import time.
jest.mock('../src/repositories/bookingRepository', () => ({
  __esModule: true,
  BookingRepository: { findById: jest.fn() },
}));
const MockBookingRepo = BookingRepository as unknown as { findById: jest.Mock };

// After the fakes, so the factories above can close over them.
import { getBookingBill } from '../src/controllers/booking/billController';

const BOOKING = {
  id: 'b-1', booking_id: 'B-1', user_id: 'user-1', provider_id: 'provider-user-9',
  status: 'completed', payment_status: 'paid', refund_status: null, currency: 'INR',
} as any;

const OWNER = { _id: 'user-1', role: 'customer' } as any;
const OTHER = { _id: 'user-2', role: 'customer' } as any;
const ADMIN_NO_SUBROLE = { _id: 'admin-1', role: 'admin' } as any;
const ADMIN = { _id: 'admin-1', role: 'admin', admin_role: 'finance_admin' } as any;
const PROVIDER = { _id: 'provider-user-9', role: 'provider' } as any;

function makeRes() {
  const res: any = {};
  res.status = jest.fn((code: number) => { res._code = code; return res; });
  res.json = jest.fn((body: any) => { res._body = body; return res; });
  return res;
}

const read = async (user: any) => {
  const res = makeRes();
  await getBookingBill({ user, params: { id: 'b-1' } } as any, res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  captured.length = 0;
  snapshotRows = [SNAPSHOT_ROW];
  breakdown = BREAKDOWN;
  MockBookingRepo.findById.mockResolvedValue(BOOKING);
  getProviderByUserIdMock.mockResolvedValue({ _id: 'prov-1' });
});

describe('getBookingBill authorization', () => {
  it('404s on an unknown booking', async () => {
    MockBookingRepo.findById.mockResolvedValue(null as any);
    const res = await read(OWNER);
    expect(res._code).toBe(404);
    expect(captured).toHaveLength(0);
  });

  it('403s a stranger and an admin without an assigned sub-role', async () => {
    const stranger = await read(OTHER);
    expect(stranger._code).toBe(403);

    const unassigned = await read(ADMIN_NO_SUBROLE);
    expect(unassigned._code).toBe(403);

    expect(captured).toHaveLength(0); // nothing read before the check passes
  });

  it('serves the owner, an assigned admin and the assigned provider', async () => {
    expect((await read(OWNER))._body.available).toBe(true);
    expect((await read(ADMIN))._body.available).toBe(true);
    expect((await read(PROVIDER))._body.available).toBe(true);
  });

  it('rejects a provider who is not the assignee', async () => {
    const res = await read({ _id: 'provider-user-77', role: 'provider' } as any);
    expect(res._code).toBe(403);
  });
});

describe('getBookingBill body', () => {
  it('mirrors the snapshot without doing arithmetic, and keeps NULL fees NULL', async () => {
    const body = (await read(OWNER))._body;

    expect(body.totals).toEqual({
      base_price: 700,
      slot_charge: 50,
      surge: 0,
      reschedule_fee: null,
      platform_fee: 59,
      platform_fee_base: 50,
      platform_fee_gst: 9,
      gst_amount: 106,
      service_gst_amount: 126,
      service_gst_rate_pct: 18,
      discount_amount: 200,
      coupon_code: 'FIRST200',
      customer_payable: 715,
    });
    expect(body.snapshot_version).toBe(3);
    expect(body.generated_at).toBe('2026-11-20T10:00:00.000Z');
    expect(body.currency).toBe('INR');
  });

  it('shows the ordered lines from the signed quote and drops unusable ones', async () => {
    const body = (await read(OWNER))._body;
    expect(body.lines).toEqual([
      { label: 'Deep cleaning', amount: 700, source: 'subservice', ref_id: 'sub-1' },
      { label: 'Slot charge', amount: 50, source: 'slot', ref_id: undefined },
      { label: 'Discount', amount: -200, source: 'coupon', ref_id: undefined },
    ]);
  });

  it('parses a breakdown stored as a JSON string', async () => {
    breakdown = JSON.stringify(BREAKDOWN);
    const body = (await read(OWNER))._body;
    expect(body.lines).toHaveLength(3);
  });

  it('never exposes partner-side money', async () => {
    const res = await read(OWNER);
    const sql = captured.map((c) => c.sql).join('\n');
    for (const banned of ['commission_amount', 'provider_share', 'commission_pct', 'cod_due_amount', 'provider_net_amount']) {
      expect(sql).not.toContain(banned);
      expect(JSON.stringify(res._body)).not.toContain(banned);
    }
  });

  it('says the bill is unavailable instead of inventing one', async () => {
    snapshotRows = [];
    const body = (await read(OWNER))._body;
    expect(body.available).toBe(false);
    expect(body.totals).toBeUndefined();
    expect(body.message).toMatch(/not available/);
    expect(body.status).toBe('completed');
  });
});

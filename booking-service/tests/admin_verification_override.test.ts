/**
 * admin_verification_override.test.ts — Phase 2.1 security closure (PART A.1/A.2)
 *
 * Proves the administrative override path is honest, authorized and audited:
 *
 *  * Only an admin holding bookings:face_override may FORCE_START /
 *    OVERRIDE_OTP; every other sub-role (and an unassigned admin) is refused
 *    before any write, through the REAL shared ceiling+grant helper.
 *  * A reason is mandatory; an anonymous override is rejected with a 400.
 *  * An override NEVER writes start_otp_verified / end_otp_verified — those
 *    flags mean "the customer shared the OTP", which an admin cannot forge.
 *  * The override lands as an append-only booking.booking_admin_overrides row
 *    plus a booking_activities entry, both in the SAME locked transaction as
 *    the guarded state transition.
 *  * A state with nothing to override no-ops and writes nothing.
 */

import type { Request } from 'express';

// ── shared: keep everything real, override only the transaction wrapper ────
let clientRef: any;
jest.mock('@bharatclap/shared', () => {
  const actual = jest.requireActual('@bharatclap/shared');
  return {
    ...actual,
    withTransaction: jest.fn(async (_p: any, fn: (c: any) => Promise<any>) => fn(clientRef)),
  };
});

// hasAdminPermission comes from the real rebuilt matrix via shared, so the
// authorization assertions test production logic, not a stub.
jest.mock('../src/middleware/authMiddleware', () => {
  const shared = jest.requireActual('@bharatclap/shared');
  return { __esModule: true, hasAdminPermission: shared.hasAdminPermission };
});

type Captured = { sql: string; params: any[] };
const captured: Captured[] = [];

let lockedStatus: string | null = 'waiting_start_otp';
let transitionGuardMatches = true;

const respond = async (sql: any, params: any[] = []): Promise<any> => {
  captured.push({ sql: String(sql), params });
  const s = String(sql);
  if (/FROM booking\.bookings/.test(s) && /FOR UPDATE/.test(s)) {
    return { rows: lockedStatus ? [{ status: lockedStatus }] : [], rowCount: lockedStatus ? 1 : 0 };
  }
  if (/UPDATE booking\.bookings/.test(s)) {
    if (!transitionGuardMatches) return { rows: [], rowCount: 0 };
    const target = /status = 'completed'/.test(s) ? 'completed' : 'in_progress';
    return { rows: [{ status: target }], rowCount: 1 };
  }
  return { rows: [], rowCount: 1 };
};

const fakeClient: any = { query: jest.fn(respond) };
const fakePool: any = { query: jest.fn(respond), connect: jest.fn(async () => fakeClient) };
clientRef = fakeClient;

jest.mock('../src/config/db', () => ({ __esModule: true, default: fakePool, getDb: jest.fn(() => fakePool) }));
jest.mock('../src/utils/providerLock', () => ({ __esModule: true, lockProviderAdvisory: jest.fn(async () => {}) }));
jest.mock('../src/repositories/bookingAmendmentRepository', () => ({
  __esModule: true,
  BookingAmendmentRepository: { sumCollectedOnlineDeltas: jest.fn(async () => 0), waiveOpenDeltas: jest.fn(async () => {}) },
}));
jest.mock('../src/utils/internalApi', () => ({
  __esModule: true,
  triggerRefundEvaluationInternal: jest.fn(async () => undefined),
}));

const preReadBooking: any = {
  id: 'b-1', booking_id: 'B-1', status: 'waiting_start_otp', provider_id: 'prov-1', payment_status: 'paid',
};
jest.mock('../src/repositories/bookingRepository', () => ({
  __esModule: true,
  mapBookingRow: (r: any) => r,
  BookingRepository: {
    findById: jest.fn(async () => ({ ...preReadBooking, status: (global as any).__preStatus ?? preReadBooking.status })),
  },
}));

import { handleBookingAdminAction } from '../src/controllers/adminActionController';
import { hasAdminPermission, PERMISSION_MATRIX } from '@bharatclap/shared';

const makeRes = (): any => {
  const r: any = { _status: 200, _json: null as any, req: { headers: {} } };
  r.status = (c: number) => { r._status = c; return r; };
  r.json = (b: any) => { r._json = b; return r; };
  r.getHeader = (_k: string) => undefined;
  r.setHeader = (_k: string, _v: any) => r;
  return r;
};

const adminReq = (user: any, body: any) =>
  ({ params: { id: 'b-1' }, body, user, headers: {} }) as unknown as Request;

const capturedText = () => captured.map((q) => q.sql).join('\n');

beforeEach(() => {
  captured.length = 0;
  lockedStatus = 'waiting_start_otp';
  transitionGuardMatches = true;
  (global as any).__preStatus = undefined;
  fakeClient.query.mockReset();
  fakeClient.query.mockImplementation(respond);
  fakePool.query.mockReset();
  fakePool.query.mockImplementation(respond);
});

describe('A. bookings:face_override is the ONLY key that opens the override', () => {
  it('the matrix grants face_override to super_admin and operations_admin only', () => {
    expect(hasAdminPermission({ admin_role: 'super_admin' } as any, 'bookings', 'face_override')).toBe(true);
    expect(hasAdminPermission({ admin_role: 'operations_admin' } as any, 'bookings', 'face_override')).toBe(true);
    expect(hasAdminPermission({ admin_role: 'finance_admin' } as any, 'bookings', 'face_override')).toBe(false);
    expect(hasAdminPermission({ admin_role: 'support_admin' } as any, 'bookings', 'face_override')).toBe(false);
    expect(PERMISSION_MATRIX.support_admin.bookings).not.toContain('face_override');
  });

  it('a support_admin FORCE_START is refused before any write (via next)', async () => {
    let thrown: any = null;
    await handleBookingAdminAction(
      adminReq({ _id: 'adm', role: 'admin', admin_role: 'support_admin' }, { action: 'FORCE_START', reason: 'x' }),
      makeRes(),
      (e: any) => { thrown = e; }
    );
    expect(thrown.statusCode).toBe(403);
    expect(captured.some((q) => /booking_admin_overrides/.test(q.sql))).toBe(false);
  });

  it('an unassigned admin is refused', async () => {
    let thrown: any = null;
    await handleBookingAdminAction(
      adminReq({ _id: 'adm', role: 'admin' }, { action: 'FORCE_START', reason: 'x' }),
      makeRes(),
      (e: any) => { thrown = e; }
    );
    expect(thrown.statusCode).toBe(403);
  });
});

describe('B. an override reason is mandatory', () => {
  it('missing reason is a 400 and writes nothing', async () => {
    let thrown: any = null;
    await handleBookingAdminAction(
      adminReq({ _id: 'adm', role: 'admin', admin_role: 'super_admin' }, { action: 'FORCE_START' }),
      makeRes(),
      (e: any) => { thrown = e; }
    );
    expect(thrown.statusCode).toBe(400);
    expect(captured.length).toBe(0);
  });

  it('a blank/whitespace reason is also rejected', async () => {
    let thrown: any = null;
    await handleBookingAdminAction(
      adminReq({ _id: 'adm', role: 'admin', admin_role: 'operations_admin' }, { action: 'OVERRIDE_OTP', reason: '   ' }),
      makeRes(),
      (e: any) => { thrown = e; }
    );
    expect(thrown.statusCode).toBe(400);
  });
});

describe('C. a start override is recorded, audited and NEVER forges the OTP', () => {
  it('super_admin FORCE_START lands an override + activity in the locked transaction', async () => {
    const res = makeRes();
    await handleBookingAdminAction(
      adminReq({ _id: 'adm-1', role: 'admin', admin_role: 'super_admin' }, { action: 'FORCE_START', reason: 'customer confirmed by phone; provider app down' }),
      res,
      (e: any) => { throw e; }
    );
    expect(res._status).toBe(200);

    const overrideInsert = captured.find((q) => /INSERT INTO booking\.booking_admin_overrides/.test(q.sql));
    expect(overrideInsert).toBeDefined();
    expect(overrideInsert!.params[1]).toBe('force_start');
    expect(overrideInsert!.params[4]).toBe('customer confirmed by phone; provider app down');
    expect(overrideInsert!.params[5]).toBe('waiting_start_otp');
    expect(overrideInsert!.params[6]).toBe('in_progress');

    const transition = captured.find((q) => /UPDATE booking\.bookings/.test(q.sql));
    expect(transition!.sql).toMatch(/status = 'in_progress'/);
    expect(transition!.sql).toMatch(/COALESCE\(start_otp_verified, false\) = false/);

    const activity = captured.find((q) => /INSERT INTO booking\.booking_activities/.test(q.sql));
    expect(activity!.params[1]).toBe('ADMIN_FORCE_START');

    // The decision row was locked first.
    expect(captured[0].sql).toMatch(/FOR UPDATE/);
  });

  it('NEITHER override writes start_otp_verified = true', async () => {
    await handleBookingAdminAction(
      adminReq({ _id: 'adm-1', role: 'admin', admin_role: 'super_admin' }, { action: 'FORCE_START', reason: 'r' }),
      makeRes(), () => {}
    );
    expect(capturedText()).not.toMatch(/start_otp_verified = true/);
  });

  it('OVERRIDE_OTP from waiting_start_otp records override_start_otp and does not set the flag', async () => {
    (global as any).__preStatus = 'waiting_start_otp';
    lockedStatus = 'waiting_start_otp';
    await handleBookingAdminAction(
      adminReq({ _id: 'adm-1', role: 'admin', admin_role: 'operations_admin' }, { action: 'OVERRIDE_OTP', reason: 'device failure' }),
      makeRes(), () => {}
    );
    const overrideInsert = captured.find((q) => /booking_admin_overrides/.test(q.sql));
    expect(overrideInsert!.params[1]).toBe('override_start_otp');
    expect(capturedText()).not.toMatch(/start_otp_verified = true/);
  });
});

describe('D. an end override completes without forging end_otp_verified', () => {
  it('OVERRIDE_OTP from waiting_end_otp records override_end_otp -> completed', async () => {
    (global as any).__preStatus = 'waiting_end_otp';
    lockedStatus = 'waiting_end_otp';
    const res = makeRes();
    await handleBookingAdminAction(
      adminReq({ _id: 'adm-1', role: 'admin', admin_role: 'super_admin' }, { action: 'OVERRIDE_OTP', reason: 'customer unreachable, service confirmed done' }),
      res, () => {}
    );
    expect(res._status).toBe(200);
    const overrideInsert = captured.find((q) => /booking_admin_overrides/.test(q.sql));
    expect(overrideInsert!.params[1]).toBe('override_end_otp');
    expect(overrideInsert!.params[6]).toBe('completed');
    expect(capturedText()).not.toMatch(/end_otp_verified = true/);
    expect(captured.some((q) => /status = 'completed'/.test(q.sql))).toBe(true);
  });
});

describe('E. concurrency and no-op safety', () => {
  it('when the guarded transition matches 0 rows the handler reports a conflict', async () => {
    transitionGuardMatches = false;
    let thrown: any = null;
    await handleBookingAdminAction(
      adminReq({ _id: 'adm-1', role: 'admin', admin_role: 'super_admin' }, { action: 'FORCE_START', reason: 'r' }),
      makeRes(),
      (e: any) => { thrown = e; }
    );
    expect(thrown.statusCode).toBe(409);
  });

  it('nothing to override (already in_progress) is a no-op that writes no override record', async () => {
    (global as any).__preStatus = 'in_progress';
    lockedStatus = 'in_progress';
    const res = makeRes();
    await handleBookingAdminAction(
      adminReq({ _id: 'adm-1', role: 'admin', admin_role: 'super_admin' }, { action: 'FORCE_START', reason: 'r' }),
      res, () => {}
    );
    expect(res._status).toBe(200);
    expect(captured.some((q) => /booking_admin_overrides/.test(q.sql))).toBe(false);
    expect(captured.some((q) => /UPDATE booking\.bookings/.test(q.sql))).toBe(false);
  });
});

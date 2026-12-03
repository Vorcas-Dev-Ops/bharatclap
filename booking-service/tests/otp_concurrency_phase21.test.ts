/**
 * otp_concurrency_phase21.test.ts — Phase 2.1 security closure (PART A.3/A.4/A.5)
 *
 * Contracts locked here, at the SQL boundary (same harness style as
 * start_verification.test.ts — mock getDb/withTransaction, capture SQL+params):
 *
 *  A. verifyEndOtp is atomic. Decisions come from the row under FOR UPDATE;
 *     the completion, the payment-collection upsert and the settlement outbox
 *     are written in the SAME transaction behind a status + already-verified
 *     guard. A concurrent loser (guard matches 0 rows) completes nothing and
 *     enqueues no settlement. Replay of an already-completed booking writes
 *     nothing.
 *
 *  B. OTP issuance is serialized (startService / finishService / resendOtp):
 *     the mint is a guarded UPDATE under the row lock, so a second concurrent
 *     issuance either no-ops (already issued) or is refused — never both write.
 *
 *  C. Face evidence is explicitly single-use: the start-gate SELECT filters
 *     out any capture already referenced by a booking's face_verification_id.
 */

import crypto from 'crypto';
const hash = (v: string) => crypto.createHash('sha256').update(v).digest('hex');
const OTP = '246810';

type Captured = { sql: string; params: any[]; via: 'pool' | 'client' };
const captured: Captured[] = [];

// ── programmable fake DB ──────────────────────────────────────────────────
let lockedRow: any = null;          // the row returned by SELECT ... FOR UPDATE
let faceRows: any[] = [];
let verifyGuardMatches = true;      // CAS guard on the *_otp_verified update
let issueGuardMatches = true;       // CAS guard on an OTP-mint status update

const isStartMint = (s: string) => /start_otp_generated_at = \$2/.test(s) && /status = 'waiting_start_otp'/.test(s);
const isEndMint = (s: string) => /end_otp_generated_at = \$2/.test(s) && /status = 'waiting_end_otp'/.test(s);

const respond = (c: 'pool' | 'client') => async (sql: any, params: any[] = []): Promise<any> => {
  captured.push({ sql: String(sql), params, via: c });
  const s = String(sql);

  if (/FROM booking\.bookings/.test(s) && /FOR UPDATE/.test(s)) {
    const providerBound = /provider_id::text = \$2/.test(s);
    if (providerBound && (!lockedRow || String(lockedRow.provider_id) !== String(params[1]))) {
      return { rows: [], rowCount: 0 };
    }
    return { rows: lockedRow ? [lockedRow] : [], rowCount: lockedRow ? 1 : 0 };
  }
  if (/FROM booking\.booking_face_verifications/.test(s)) {
    return { rows: faceRows, rowCount: faceRows.length };
  }
  // Completion (end) — guarded by status + end_otp_verified = false.
  if (/UPDATE booking\.bookings/.test(s) && /SET end_otp_verified = true/.test(s)) {
    if (!verifyGuardMatches) return { rows: [], rowCount: 0 };
    const nextStatus = params[1];
    return { rows: [{ ...lockedRow, status: nextStatus, end_otp_verified: true }], rowCount: 1 };
  }
  // Start — guarded by status + start_otp_verified = false.
  if (/UPDATE booking\.bookings/.test(s) && /SET start_otp_verified = true/.test(s)) {
    if (!verifyGuardMatches) return { rows: [], rowCount: 0 };
    return { rows: [{ ...lockedRow, status: 'in_progress', start_otp_verified: true }], rowCount: 1 };
  }
  // OTP mint (start or end) — guarded by status.
  if (/UPDATE booking\.bookings/.test(s) && (isStartMint(s) || isEndMint(s))) {
    if (!issueGuardMatches) return { rows: [], rowCount: 0 };
    const status = isEndMint(s) ? 'waiting_end_otp' : 'waiting_start_otp';
    return { rows: [{ ...lockedRow, status }], rowCount: 1 };
  }
  // resend: pure hash/expiry update guarded by status (no status literal flip on start resend).
  if (/UPDATE booking\.bookings/.test(s) && /start_otp = \$1, start_otp_generated_at = \$2, start_otp_expires_at = \$3, start_otp_attempts = 0/.test(s) && !/status = 'waiting_start_otp'/.test(s)) {
    return issueGuardMatches ? { rows: [{ ...lockedRow }], rowCount: 1 } : { rows: [], rowCount: 0 };
  }
  // expiry grace flip, attempt bumps, payment-collection upsert, settlement outbox, activity audit
  return { rows: [], rowCount: 1 };
};

const client: any = { query: jest.fn(respond('client')), release: jest.fn() };
const pool: any = { connect: jest.fn(async () => client), query: jest.fn(respond('pool')) };

jest.mock('../src/config/db', () => ({ __esModule: true, default: pool, getDb: jest.fn(() => pool) }));
jest.mock('@bharatclap/shared', () => ({
  __esModule: true,
  withTransaction: jest.fn(async (_p: any, fn: (c: any) => Promise<any>) => fn(client)),
  getInternalServiceKey: jest.fn(() => 'test-key'),
}));

const sendNotificationMock: jest.Mock = jest.fn(async () => undefined);
jest.mock('../src/utils/internalApi', () => ({
  __esModule: true,
  getUsersBatch: jest.fn(async () => [{ name: 'C', phone: null }]),
  getProvidersBatch: jest.fn(async () => []),
  getActiveMembershipFeatures: jest.fn(async () => null),
  sendNotification: (...a: any[]) => sendNotificationMock(...a),
  sendProviderNotification: jest.fn(async () => undefined),
  sendAdminNotification: jest.fn(async () => undefined),
  enqueueSmsNotification: jest.fn(async () => undefined),
  emitSocketEvent: jest.fn(async () => undefined),
  getProviderByUserId: jest.fn(async () => ({ _id: 'prov-1' })),
  updateProviderStatusInternal: jest.fn(async () => undefined),
  expireJobRequestsForBookings: jest.fn(async () => undefined),
  triggerRefundEvaluationInternal: jest.fn(async () => undefined),
}));

const axiosGet: jest.Mock = jest.fn(async () => ({ data: { id: 'prov-1' } }));
jest.mock('axios', () => ({ __esModule: true, default: { get: (...a: any[]) => axiosGet(...a), post: jest.fn(async () => ({})) } }));

// Money / coupon / amendment collaborators touched after completion.
const sumCollectedOnlineDeltasMock: jest.Mock = jest.fn(async () => 0);
jest.mock('../src/repositories/bookingAmendmentRepository', () => ({
  __esModule: true,
  BookingAmendmentRepository: { sumCollectedOnlineDeltas: (...a: any[]) => sumCollectedOnlineDeltasMock(...a), waiveOpenDeltas: jest.fn(async () => {}) },
}));
jest.mock('../src/repositories/paymentCollectionAuditRepository', () => ({
  __esModule: true,
  PaymentCollectionAuditRepository: { log: jest.fn(async () => undefined) },
}));
jest.mock('../src/repositories/couponRedemptionRepository', () => ({
  __esModule: true,
  CouponRedemptionRepository: { deleteByBookingId: jest.fn(async () => undefined) },
}));

let preRead: any = null;
jest.mock('../src/repositories/bookingRepository', () => ({
  __esModule: true,
  mapBookingRow: (r: any) => r,
  BookingRepository: { findById: jest.fn(async () => preRead) },
}));

import {
  verifyEndOtp,
  startService,
  finishService,
  resendOtp,
  verifyStartOtp,
} from '../src/controllers/booking/otpController';

const makeRes = (): any => {
  const r: any = { _status: 200, _json: null as any };
  r.status = (c: number) => { r._status = c; return r; };
  r.json = (b: any) => { r._json = b; return r; };
  return r;
};
const req = (
  body: any = {},
  params: any = { id: 'b-1' },
  user: any = { _id: 'provider-user-1', role: 'provider' }
) => ({
  params, body, user, headers: { authorization: 'Bearer x' },
  originalUrl: '/api/bookings/b-1/x', method: 'POST',
}) as any;

const waitingEnd = (over: any = {}) => ({
  id: 'b-1', booking_id: 'B-1', user_id: 'user-1', provider_id: 'provider-user-1',
  status: 'waiting_end_otp',
  end_otp: hash(OTP),
  end_otp_generated_at: new Date(),
  end_otp_expires_at: new Date(Date.now() + 5 * 60_000),
  end_otp_attempts: 0,
  end_otp_verified: false,
  payment_status: 'paid',
  payable_amount: 1000, base_price: 1000, version: 6,
  ...over,
});

const passedFace = (over: any = {}) => ({
  id: 'face-1', provider_id: 'provider-user-1', status: 'passed', method: 'vendor',
  liveness_passed: true, override_reason: null, created_at: new Date(Date.now() - 60_000), ...over,
});

const clientSqls = () => captured.filter((q) => q.via === 'client').map((q) => q.sql);
const completionWrites = () => captured.filter((q) => /SET end_otp_verified = true|INSERT INTO booking\.settlement_outbox/.test(q.sql));

beforeEach(() => {
  captured.length = 0;
  lockedRow = waitingEnd();
  preRead = waitingEnd();
  faceRows = [];
  verifyGuardMatches = true;
  issueGuardMatches = true;
  sendNotificationMock.mockClear();
  sumCollectedOnlineDeltasMock.mockClear();
  axiosGet.mockClear();
  axiosGet.mockImplementation(async () => ({ data: { id: 'prov-1' } }));
  client.query.mockReset();
  client.query.mockImplementation(respond('client'));
  pool.query.mockReset();
  pool.query.mockImplementation(respond('pool'));
  delete process.env.REQUIRE_FACE_VERIFICATION_AT_START;
  delete process.env.NODE_ENV;
});

describe('A. verifyEndOtp completion is atomic', () => {
  it('locks first, then completes + records the payment projection and settlement in one transaction', async () => {
    const res = makeRes();
    await verifyEndOtp(req({ otp: OTP }), res);

    expect(res._status).toBe(200);
    expect(res._json.message).toBe('Booking completed successfully');
    const cs = clientSqls();
    expect(cs[0]).toMatch(/FROM booking\.bookings/);
    expect(cs[0]).toMatch(/FOR UPDATE/);
    expect(cs[0]).toMatch(/provider_id::text = \$2/);
    expect(captured.find((q) => q.via === 'client')!.params[1]).toBe('provider-user-1');
    const completeIdx = cs.findIndex((s) => /SET end_otp_verified = true/.test(s));
    const settleIdx = cs.findIndex((s) => /INSERT INTO booking\.settlement_outbox/.test(s));
    const projIdx = cs.findIndex((s) => /INSERT INTO booking\.booking_payment_collections/.test(s));
    expect(completeIdx).toBeGreaterThan(-1);
    expect(settleIdx).toBeGreaterThan(completeIdx); // settlement only after the guard matched
    expect(projIdx).toBeGreaterThan(completeIdx);
    expect(sendNotificationMock).toHaveBeenCalled();
  });

  it('the completion update is a guarded compare-and-set on status and the verified flag', async () => {
    const res = makeRes();
    await verifyEndOtp(req({ otp: OTP }), res);
    const complete = captured.find((q) => /SET end_otp_verified = true/.test(q.sql));
    expect(complete!.sql).toMatch(/AND status = ANY\(\$9::text\[\]\)/);
    expect(complete!.sql).toMatch(/COALESCE\(end_otp_verified, false\) = false/);
    expect(complete!.params[8]).toEqual(['in_progress', 'waiting_end_otp']);
    expect(complete!.via).toBe('client');
  });

  it('the loser of a concurrent completion gets 409 and neither settles nor notifies', async () => {
    verifyGuardMatches = false;
    const res = makeRes();
    await verifyEndOtp(req({ otp: OTP }), res);

    expect(res._status).toBe(409);
    expect(res._json.code).toBe('END_VERIFICATION_CONFLICT');
    expect(captured.some((q) => /INSERT INTO booking\.settlement_outbox/.test(q.sql))).toBe(false);
    expect(sendNotificationMock).not.toHaveBeenCalled();
  });

  it('re-verifying an already-completed booking replays and writes nothing', async () => {
    lockedRow = waitingEnd({ status: 'completed' });
    preRead = lockedRow;
    const res = makeRes();
    await verifyEndOtp(req({ otp: OTP }), res);

    expect(res._status).toBe(200);
    expect(res._json.message).toBe('Booking already completed');
    expect(completionWrites().length).toBe(0);
    expect(sendNotificationMock).not.toHaveBeenCalled();
  });

  it('a wrong end OTP bumps the attempt counter inside the transaction and never completes', async () => {
    const res = makeRes();
    await verifyEndOtp(req({ otp: '000000' }), res);

    expect(res._status).toBe(400);
    expect(res._json.message).toMatch(/4 attempts remaining/);
    const bump = captured.find((q) => /SET end_otp_attempts = \$1/.test(q.sql));
    expect(bump).toBeDefined();
    expect(bump!.via).toBe('client');
    expect(bump!.params[0]).toBe(1);
    expect(completionWrites().length).toBe(0);
  });

  it('max attempts, expiry and a missing end OTP are each refused without completion', async () => {
    lockedRow = waitingEnd({ end_otp_attempts: 5 });
    preRead = lockedRow;
    let res = makeRes();
    await verifyEndOtp(req({ otp: OTP }), res);
    expect(res._status).toBe(400);
    expect(res._json.message).toMatch(/Maximum OTP verification attempts/);
    expect(completionWrites().length).toBe(0);

    captured.length = 0;
    lockedRow = waitingEnd({ end_otp_expires_at: new Date(Date.now() - 60_000), end_otp_generated_at: new Date(Date.now() - 60_000) });
    preRead = lockedRow;
    res = makeRes();
    await verifyEndOtp(req({ otp: OTP }), res);
    expect(res._status).toBe(400);
    expect(res._json.message).toMatch(/expired/i);
    expect(completionWrites().length).toBe(0);

    captured.length = 0;
    lockedRow = waitingEnd({ end_otp: null, status: 'in_progress' });
    preRead = lockedRow;
    res = makeRes();
    await verifyEndOtp(req({ otp: OTP }), res);
    expect(res._status).toBe(400);
    expect(completionWrites().length).toBe(0);
  });

  it('authorizes the assigned auth-user without a provider-profile lookup', async () => {
    const res = makeRes();
    await verifyEndOtp(req({ otp: OTP }), res);
    expect(res._status).toBe(200);
    expect(axiosGet).not.toHaveBeenCalled();
  });

  it('a provider who is not the assignee is rejected before any transaction opens', async () => {
    const res = makeRes();
    await verifyEndOtp(
      req({ otp: OTP }, { id: 'b-1' }, { _id: 'provider-user-2', role: 'provider' }),
      res
    );
    expect(res._status).toBe(403);
    expect(captured.length).toBe(0);
  });

  it('an unassigned booking cannot be completed by an arbitrary provider', async () => {
    lockedRow = waitingEnd({ provider_id: null });
    preRead = lockedRow;
    const res = makeRes();
    await verifyEndOtp(req({ otp: OTP }), res);
    expect(res._status).toBe(403);
    expect(captured.length).toBe(0);
  });
  it('rejects administrative principals on every provider OTP endpoint', async () => {
    const admin = { _id: 'admin-1', role: 'admin', admin_role: 'operations_admin' };
    const calls: Array<(res: any) => Promise<void>> = [
      (res) => startService(req({}, { id: 'b-1' }, admin), res),
      (res) => verifyStartOtp(req({ otp: OTP }, { id: 'b-1' }, admin), res),
      (res) => finishService(req({ afterPhotos: ['p1'] }, { id: 'b-1' }, admin), res),
      (res) => verifyEndOtp(req({ otp: OTP }, { id: 'b-1' }, admin), res),
      (res) => resendOtp(req({ type: 'start' }, { id: 'b-1' }, admin), res),
    ];

    for (const call of calls) {
      captured.length = 0;
      const res = makeRes();
      await call(res);
      expect(res._status).toBe(403);
      expect(res._json.message).toMatch(/audited override workflow/);
      expect(captured.length).toBe(0);
    }
  });

  it('fails closed when the booking is reassigned after the authorization pre-read', async () => {
    preRead = waitingEnd({ provider_id: 'provider-user-1' });
    lockedRow = waitingEnd({ provider_id: 'provider-user-2' });
    const res = makeRes();
    await verifyEndOtp(req({ otp: OTP }), res);

    expect(res._status).toBe(404);
    expect(completionWrites().length).toBe(0);
    expect(sendNotificationMock).not.toHaveBeenCalled();
  });
});

describe('B. OTP issuance is serialized under the row lock', () => {
  it('startService mints the start OTP with a status-guarded update inside a transaction', async () => {
    lockedRow = { ...waitingEnd(), status: 'arrived' };
    preRead = lockedRow;
    const res = makeRes();
    await startService(req(), res);

    expect(res._status).toBe(200);
    const cs = clientSqls();
    expect(cs[0]).toMatch(/FOR UPDATE/);
    expect(cs[0]).toMatch(/provider_id::text = \$2/);
    expect(captured.find((q) => q.via === 'client')!.params[1]).toBe('provider-user-1');
    const mint = cs.find((s) => /SET start_otp = \$1/.test(s) && /AND status = \$5/.test(s));
    expect(mint).toBeDefined();
  });

  it('a second startService that finds the OTP already waiting no-ops (no mint)', async () => {
    lockedRow = { ...waitingEnd(), status: 'waiting_start_otp' };
    preRead = lockedRow;
    const res = makeRes();
    await startService(req(), res);

    expect(res._status).toBe(200);
    expect(res._json.message).toBe('Start OTP already sent to customer');
    expect(captured.some((q) => /SET start_otp = \$1/.test(q.sql))).toBe(false);
  });

  it('finishService guards the end-OTP mint by status', async () => {
    lockedRow = { ...waitingEnd(), status: 'in_progress' };
    preRead = lockedRow;
    const res = makeRes();
    await finishService(req({ afterPhotos: ['p1'] }), res);

    expect(res._status).toBe(200);
    const mint = clientSqls().find((s) => /SET end_otp = \$1/.test(s));
    expect(clientSqls()[0]).toMatch(/provider_id::text = \$2/);
    expect(captured.find((q) => q.via === 'client')!.params[1]).toBe('provider-user-1');
    expect(mint).toMatch(/status = ANY\(\$6::text\[\]\)/);
  });

  it('concurrent start resend: when the guard fails it refuses rather than double-minting', async () => {
    lockedRow = waitingEnd({ status: 'waiting_start_otp' });
    preRead = lockedRow;
    issueGuardMatches = false;
    const res = makeRes();
    await resendOtp(req({ type: 'start' }), res);

    expect(res._status).toBe(400);
    expect(res._json.message).toBe('Booking status is not waiting for start OTP');
    expect(sendNotificationMock).not.toHaveBeenCalled();
  });

  it('a successful start resend rewrites hash+expiry atomically under the lock', async () => {
    lockedRow = waitingEnd({ status: 'waiting_start_otp' });
    preRead = lockedRow;
    const res = makeRes();
    await resendOtp(req({ type: 'start' }), res);

    expect(res._status).toBe(200);
    const cs = clientSqls();
    expect(cs[0]).toMatch(/FOR UPDATE/);
    expect(cs[0]).toMatch(/provider_id::text = \$2/);
    expect(captured.find((q) => q.via === 'client')!.params[1]).toBe('provider-user-1');
    const update = cs.find((s) => /UPDATE booking\.bookings/.test(s) && /start_otp = \$1/.test(s));
    expect(update).toMatch(/AND status = \$5/);
  });

  it('a start resend from a state that never issued a start OTP is refused', async () => {
    lockedRow = waitingEnd({ status: 'completed' });
    preRead = lockedRow;
    const res = makeRes();
    await resendOtp(req({ type: 'start' }), res);
    expect(res._status).toBe(400);
  });
});

describe('C. face evidence is explicitly single-use', () => {
  it('the start gate excludes any capture already referenced by a booking face_verification_id', async () => {
    process.env.REQUIRE_FACE_VERIFICATION_AT_START = 'true';
    lockedRow = waitingEnd({
      status: 'waiting_start_otp',
      start_otp: hash(OTP), start_otp_generated_at: new Date(),
      start_otp_expires_at: new Date(Date.now() + 5 * 60_000), start_otp_attempts: 0, start_otp_verified: false,
    });
    preRead = { ...lockedRow, end_otp: null };
    faceRows = [passedFace()];

    const res = makeRes();
    await verifyStartOtp(req({ otp: OTP }), res);

    const faceSelect = clientSqls().find((s) => /FROM booking\.booking_face_verifications/.test(s));
    expect(clientSqls()[0]).toMatch(/provider_id::text = \$2/);
    expect(captured.find((q) => q.via === 'client')!.params[1]).toBe('provider-user-1');
    expect(faceSelect).toBeDefined();
    expect(faceSelect).toMatch(/NOT EXISTS/);
    expect(faceSelect).toMatch(/consumed\.face_verification_id = v\.id/);
  });
});

/**
 * start_verification.test.ts — Phase 2 (atomic start verification)
 *
 * Contracts locked here, asserted at the SQL boundary (same harness style as
 * amendment_concurrency.test.ts / price_approval_and_locks.test.ts — mock
 * getDb/withTransaction, capture SQL and params):
 *
 *  A. ATOMICITY
 *     The decision inputs (status, attempt budget, expiry, OTP hash, face
 *     evidence) are read from the booking row under SELECT ... FOR UPDATE, and
 *     the transition itself is a guarded UPDATE in the SAME transaction. No
 *     write may happen before the row lock.
 *
 *  B. CONCURRENCY
 *     Two racing correct-OTP requests: only the guard-matched one transitions.
 *     The loser sees 0 rows, gets 409, and must not write the success audit nor
 *     notify.
 *
 *  C. REPLAY
 *     Re-verifying after the service already started writes nothing at all and
 *     reports the current state. A wrong OTP increments the attempt counter
 *     inside the transaction, so concurrent guesses cannot lose a count.
 *
 *  D. EVIDENCE, NOT ASSERTIONS
 *     A client that sends face_verified/face_verification_id in the body gets
 *     exactly the same answer as one that does not: the only accepted proof is
 *     a booking.booking_face_verifications row, which must be the newest word,
 *     bound to the assigned provider, liveness-passed and fresh.
 *
 *  E. AUTHORIZATION
 *     A provider who is not the assignee is rejected before a transaction is
 *     even opened.
 *
 *  F. LEGACY BYPASS CLOSED
 *     POST /:id/verify can no longer complete a booking or enqueue a
 *     settlement; it answers 410 and writes nothing.
 */

import crypto from 'crypto';

const hash = (v: string) => crypto.createHash('sha256').update(v).digest('hex');
const START_OTP = '246810';

type Captured = { sql: string; params: any[]; via: 'pool' | 'client' };
const captured: Captured[] = [];

// ── programmable fake DB ──────────────────────────────────────────────────
let bookingRow: any = null;
let faceRows: any[] = [];
let guardMatchesRow = true; // false => the CAS guard matched 0 rows (concurrent loser)

const respond = (c: 'pool' | 'client') => async (sql: any, params: any[] = []): Promise<any> => {
  captured.push({ sql: String(sql), params, via: c });
  const s = String(sql);

  if (/FROM booking\.bookings/.test(s) && /FOR UPDATE/.test(s)) {
    return { rows: bookingRow ? [bookingRow] : [], rowCount: bookingRow ? 1 : 0 };
  }
  if (/FROM booking\.booking_face_verifications/.test(s)) {
    return { rows: faceRows, rowCount: faceRows.length };
  }
  if (/UPDATE booking\.bookings/.test(s) && /SET start_otp_verified = true/.test(s)) {
    if (!guardMatchesRow) return { rows: [], rowCount: 0 };
    return {
      rows: [{ ...bookingRow, status: 'in_progress', start_otp_verified: true }],
      rowCount: 1,
    };
  }
  return { rows: [], rowCount: 1 };
};

const client: any = { query: jest.fn(respond('client')), release: jest.fn() };
const pool: any = { connect: jest.fn(async () => client), query: jest.fn(respond('pool')) };

jest.mock('../src/config/db', () => ({
  __esModule: true,
  default: pool,
  getDb: jest.fn(() => pool),
}));

jest.mock('@bharatclap/shared', () => ({
  __esModule: true,
  withTransaction: jest.fn(async (_p: any, fn: (c: any) => Promise<any>) => fn(client)),
  getInternalServiceKey: jest.fn(() => 'test-key'),
}));

const sendNotificationMock: jest.Mock = jest.fn(async () => undefined);
const getProviderByUserIdMock: jest.Mock = jest.fn(async () => ({ _id: 'prov-1' }));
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
  // Needed by lifecycleController (the generic status endpoint) in section H.
  getProviderByUserId: (...a: any[]) => getProviderByUserIdMock(...a),
  updateProviderStatusInternal: jest.fn(async () => undefined),
  expireJobRequestsForBookings: jest.fn(async () => undefined),
  triggerRefundEvaluationInternal: jest.fn(async () => undefined),
}));

// Legacy provider-profile lookup must not participate in OTP authorization.
const axiosGet: jest.Mock = jest.fn(async (_url: string, _cfg?: any) => ({ data: { id: 'prov-1' } }));
jest.mock('axios', () => ({
  __esModule: true,
  default: { get: (...a: any[]) => axiosGet(...a) },
}));

// The controller pre-reads the booking for authorization only; the generic
// lifecycle endpoint in section H reads the same holder.
const dbState = {
  preReadBooking: {
    id: 'b-1', booking_id: 'B-1', user_id: 'user-1', provider_id: 'provider-user-1',
    status: 'waiting_start_otp', version: 4,
  } as any,
};
const atomicStatusTransitionMock: jest.Mock = jest.fn(async (_id: any, _from: any, to: string) => ({ id: 'b-1', status: to }));
jest.mock('../src/repositories/bookingRepository', () => ({
  __esModule: true,
  mapBookingRow: (r: any) => r,
  BookingRepository: {
    findById: jest.fn(async () => dbState.preReadBooking),
    atomicStatusTransition: (...a: any[]) => atomicStatusTransitionMock(...a),
  },
}));

import {
  verifyStartOtp,
  verifyBookingOtp,
} from '../src/controllers/booking/otpController';
import { updateBookingStatus } from '../src/controllers/booking/lifecycleController';
import { evaluateFaceEvidence } from '../src/services/startVerificationPolicy';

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
  params, body,
  user,
  headers: { authorization: 'Bearer x' },
  originalUrl: '/api/bookings/b-1/verify-start-otp',
  method: 'POST',
}) as any;

const waitingBooking = (over: any = {}) => ({
  id: 'b-1', booking_id: 'B-1', user_id: 'user-1', provider_id: 'provider-user-1',
  status: 'waiting_start_otp',
  start_otp: hash(START_OTP),
  start_otp_generated_at: new Date(),
  start_otp_expires_at: new Date(Date.now() + 5 * 60_000),
  start_otp_attempts: 0,
  start_otp_verified: false,
  version: 4,
  ...over,
});

const passedFace = (over: any = {}) => ({
  id: 'face-1', provider_id: 'provider-user-1', status: 'passed', method: 'vendor',
  liveness_passed: true, override_reason: null,
  created_at: new Date(Date.now() - 60_000),
  ...over,
});

const sqls = (via?: 'pool' | 'client') =>
  captured.filter((q) => !via || q.via === via).map((q) => q.sql);
const writes = () => captured.filter((q) => /UPDATE booking\.bookings|INSERT INTO booking\.settlement_outbox/.test(q.sql));

beforeEach(() => {
  captured.length = 0;
  bookingRow = waitingBooking();
  faceRows = [];
  guardMatchesRow = true;
  dbState.preReadBooking = {
    id: 'b-1', booking_id: 'B-1', user_id: 'user-1', provider_id: 'provider-user-1',
    status: 'waiting_start_otp', version: 4,
  };
  sendNotificationMock.mockClear();
  getProviderByUserIdMock.mockClear();
  getProviderByUserIdMock.mockImplementation(async () => ({ _id: 'prov-1' }));
  atomicStatusTransitionMock.mockClear();
  axiosGet.mockClear();
  axiosGet.mockImplementation(async () => ({ data: { id: 'prov-1' } }));
  client.query.mockReset();
  client.query.mockImplementation(respond('client'));
  pool.query.mockReset();
  pool.query.mockImplementation(respond('pool'));
  // Gate is off by default; face tests switch it on explicitly.
  delete process.env.REQUIRE_FACE_VERIFICATION_AT_START;
  delete process.env.NODE_ENV;
});

describe('A. the start decision is made under a row lock, in one transaction', () => {
  it('locks the booking before reading anything else and writes nothing beforehand', async () => {
    const res = makeRes();
    await verifyStartOtp(req({ otp: START_OTP }), res);

    expect(res._status).toBe(200);
    const clientSqls = sqls('client');
    const lockIdx = clientSqls.findIndex((s) => /FROM booking\.bookings/.test(s) && /FOR UPDATE/.test(s));
    expect(lockIdx).toBe(0); // the very first statement inside the transaction
    expect(clientSqls.slice(0, lockIdx).some((s) => /UPDATE|INSERT/.test(s))).toBe(false);
  });

  it('reads attempts/expiry/OTP from the LOCKED row, not from the pre-read', async () => {
    // The unlocked pre-read says waiting; the locked row says the truth.
    bookingRow = waitingBooking({ start_otp_attempts: 5 });
    const res = makeRes();
    await verifyStartOtp(req({ otp: START_OTP }), res);

    expect(res._status).toBe(400);
    expect(res._json.message).toMatch(/Maximum OTP verification attempts/);
    expect(writes().some((q) => /status = 'in_progress'/.test(q.sql))).toBe(false);
  });

  it('guards the transition with the expected status and an already-verified check', async () => {
    const res = makeRes();
    await verifyStartOtp(req({ otp: START_OTP }), res);

    const transition = captured.find((q) => /UPDATE booking\.bookings/.test(q.sql) && /SET start_otp_verified = true/.test(q.sql));
    expect(transition).toBeDefined();
    expect(transition!.sql).toMatch(/AND status = \$5/);
    expect(transition!.sql).toMatch(/COALESCE\(start_otp_verified, false\) = false/);
    expect(transition!.params[4]).toBe('waiting_start_otp');
    expect(transition!.via).toBe('client'); // same connection as the lock
  });

  it('writes the success audit inside the same transaction, after the transition', async () => {
    const res = makeRes();
    await verifyStartOtp(req({ otp: START_OTP }), res);
    expect(res._status).toBe(200);

    const clientSqls = sqls('client');
    const transitionIdx = clientSqls.findIndex((s) => /SET start_otp_verified = true/.test(s));
    const auditIdx = clientSqls.findIndex(
      (s) => /INSERT INTO booking\.booking_activities/.test(s)
    );
    expect(auditIdx).toBeGreaterThan(transitionIdx);
    const audit = captured.find((q) => /INSERT INTO booking\.booking_activities/.test(q.sql));
    expect(audit!.params[1]).toBe('START_OTP_VERIFICATION_SUCCESS');
    // Evidence and audit must not leak onto the pool connection (outside the tx).
    expect(audit!.via).toBe('client');
  });
});

describe('B. concurrency — the loser of the race does not double-start', () => {
  it('a guard that matches 0 rows returns 409, writes no audit and notifies nobody', async () => {
    guardMatchesRow = false; // the winner flipped the row between our read and write
    const res = makeRes();
    await verifyStartOtp(req({ otp: START_OTP }), res);

    expect(res._status).toBe(409);
    expect(res._json.code).toBe('START_VERIFICATION_CONFLICT');
    expect(captured.some((q) => /START_OTP_VERIFICATION_SUCCESS/.test(String(q.params?.[1] ?? '')))).toBe(false);
    expect(sendNotificationMock).not.toHaveBeenCalled();
  });

  it('two sequential correct-OTP requests: first starts, second replays without a write', async () => {
    const first = makeRes();
    await verifyStartOtp(req({ otp: START_OTP }), first);
    expect(first._status).toBe(200);

    // The winner's committed state is what the second request now locks.
    captured.length = 0;
    sendNotificationMock.mockClear();
    bookingRow = waitingBooking({ status: 'in_progress', start_otp_verified: true, started_at: new Date() });

    const second = makeRes();
    await verifyStartOtp(req({ otp: START_OTP }), second);

    expect(second._status).toBe(200);
    expect(second._json.message).toBe('Service already started');
    expect(writes().length).toBe(0);
    expect(sendNotificationMock).not.toHaveBeenCalled();
    // Still took the row lock before answering.
    expect(sqls('client')[0]).toMatch(/FOR UPDATE/);
  });
});

describe('C. replay and attempt accounting', () => {
  it('a wrong OTP increments the counter inside the transaction and never transitions', async () => {
    const res = makeRes();
    await verifyStartOtp(req({ otp: '000000' }), res);

    expect(res._status).toBe(400);
    expect(res._json.message).toMatch(/4 attempts remaining/);
    const bump = captured.find((q) => /UPDATE booking\.bookings/.test(q.sql) && /start_otp_attempts = \$1/.test(q.sql));
    expect(bump).toBeDefined();
    expect(bump!.via).toBe('client');   // atomic, not a detached pool write
    expect(bump!.params[0]).toBe(1);
    expect(writes().some((q) => /SET start_otp_verified = true/.test(q.sql))).toBe(false);
  });

  it('an expired OTP is rejected without a transition', async () => {
    bookingRow = waitingBooking({ start_otp_expires_at: new Date(Date.now() - 60_000) });
    const res = makeRes();
    await verifyStartOtp(req({ otp: START_OTP }), res);

    expect(res._status).toBe(400);
    expect(res._json.message).toMatch(/expired/i);
    expect(writes().length).toBe(0);
  });

  it('a status that never had a start OTP cannot be verified', async () => {
    bookingRow = waitingBooking({ status: 'arrived', start_otp: null, start_otp_expires_at: null, start_otp_generated_at: null });
    const res = makeRes();
    await verifyStartOtp(req({ otp: START_OTP }), res);

    expect(res._status).toBe(400);
    expect(writes().length).toBe(0);
  });

  it('a cancelled booking cannot be started through this endpoint', async () => {
    bookingRow = waitingBooking({ status: 'cancelled' });
    const res = makeRes();
    await verifyStartOtp(req({ otp: START_OTP }), res);

    expect(res._status).toBe(400);
    expect(res._json.status).toBe('cancelled');
    expect(writes().length).toBe(0);
  });
});

describe('D. face evidence is read from the database, never asserted by the client', () => {
  it('blocks the start when the gate is on and no evidence row exists', async () => {
    process.env.REQUIRE_FACE_VERIFICATION_AT_START = 'true';
    const res = makeRes();
    await verifyStartOtp(req({ otp: START_OTP }), res);

    expect(res._status).toBe(403);
    expect(res._json.code).toBe('FACE_VERIFICATION_REQUIRED');
    expect(writes().some((q) => /SET start_otp_verified = true/.test(q.sql))).toBe(false);
    expect(sendNotificationMock).not.toHaveBeenCalled();
    // The rejection itself is audited.
    expect(captured.some((q) => /START_FACE_VERIFICATION_REJECTED/.test(String(q.params?.[1] ?? '')))).toBe(true);
  });

  it('ignores client-claimed success (face_verified / face_verification_id in the body)', async () => {
    process.env.REQUIRE_FACE_VERIFICATION_AT_START = 'true';
    const res = makeRes();
    await verifyStartOtp(
      req({ otp: START_OTP, face_verified: true, face_verification_id: 'face-1', liveness_passed: true }),
      res
    );

    expect(res._status).toBe(403);
    expect(res._json.code).toBe('FACE_VERIFICATION_REQUIRED');
    expect(writes().length).toBe(0);
  });

  it('consumes fresh, liveness-passed evidence bound to the assigned provider', async () => {
    process.env.REQUIRE_FACE_VERIFICATION_AT_START = 'true';
    const at = new Date(Date.now() - 60_000);
    faceRows = [passedFace({ created_at: at })];

    const res = makeRes();
    await verifyStartOtp(req({ otp: START_OTP }), res);

    expect(res._status).toBe(200);
    const transition = captured.find((q) => /SET start_otp_verified = true/.test(q.sql));
    // Params: [verifiedAt, start_face_passed_at, face_verification_id, rowId, expectedStatus]
    expect(transition!.params[1]).toEqual(at);     // start_face_passed_at = the evidence moment
    expect(transition!.params[2]).toBe('face-1');  // face_verification_id (single-use stamp)
    expect(transition!.params[0]).toBeInstanceOf(Date);
  });

  it('a provider reassignment invalidates the previous provider pass', async () => {
    process.env.REQUIRE_FACE_VERIFICATION_AT_START = 'true';
    faceRows = [passedFace({ provider_id: 'prov-OLD' })];

    const res = makeRes();
    await verifyStartOtp(req({ otp: START_OTP }), res);

    expect(res._status).toBe(403);
    expect(res._json.code).toBe('FACE_VERIFICATION_PROVIDER_MISMATCH');
    expect(writes().length).toBe(0);
  });

  it('stale evidence outside the freshness window is rejected', async () => {
    process.env.REQUIRE_FACE_VERIFICATION_AT_START = 'true';
    faceRows = [passedFace({ created_at: new Date(Date.now() - 40 * 60_000) })];

    const res = makeRes();
    await verifyStartOtp(req({ otp: START_OTP }), res);

    expect(res._status).toBe(403);
    expect(res._json.code).toBe('FACE_VERIFICATION_EXPIRED');
  });

  it('a pass without a liveness result is not evidence', async () => {
    process.env.REQUIRE_FACE_VERIFICATION_AT_START = 'true';
    faceRows = [passedFace({ liveness_passed: false })];

    const res = makeRes();
    await verifyStartOtp(req({ otp: START_OTP }), res);

    expect(res._status).toBe(403);
    expect(res._json.code).toBe('FACE_VERIFICATION_NOT_PASSED');
  });
});

describe('E. authorization', () => {
  it('authorizes the assigned auth-user even when the provider-profile id differs', async () => {
    const res = makeRes();
    await verifyStartOtp(req({ otp: START_OTP }), res);

    expect(res._status).toBe(200);
    expect(axiosGet).not.toHaveBeenCalled();
  });

  it('a provider who is not the assignee is rejected before a transaction opens', async () => {
    const res = makeRes();
    await verifyStartOtp(
      req({ otp: START_OTP }, { id: 'b-1' }, { _id: 'provider-user-2', role: 'provider' }),
      res
    );

    expect(res._status).toBe(403);
    expect(captured.length).toBe(0); // no lock, no read, no write
  });

  it('an unassigned booking cannot be started by an arbitrary provider', async () => {
    dbState.preReadBooking = { ...dbState.preReadBooking, provider_id: null };
    const res = makeRes();
    await verifyStartOtp(req({ otp: START_OTP }), res);

    expect(res._status).toBe(403);
    expect(captured.length).toBe(0);
  });

  it('an empty provider identity is refused, never treated as authorized', async () => {
    const res = makeRes();
    await verifyStartOtp(
      req({ otp: START_OTP }, { id: 'b-1' }, { _id: '', role: 'provider' }),
      res
    );
    expect(res._status).toBe(403);
    expect(captured.length).toBe(0);
  });

  it('an admin without an assigned sub-role is refused', async () => {
    const res = makeRes();
    await verifyStartOtp(
      req({ otp: START_OTP }, { id: 'b-1' }, { _id: 'admin-1', role: 'admin' }),
      res
    );
    expect(res._status).toBe(403);
    expect(captured.length).toBe(0);
  });

  it('a scoped support admin must use the audited override path', async () => {
    const res = makeRes();
    await verifyStartOtp(
      req({ otp: START_OTP }, { id: 'b-1' }, { _id: 'admin-1', role: 'admin', admin_role: 'support_admin' }),
      res
    );
    expect(res._status).toBe(403);
    expect(res._json.message).toMatch(/audited override workflow/);
    expect(captured.length).toBe(0);
  });
});

describe('F. legacy verification bypass is closed', () => {
  it('POST /:id/verify answers 410 and cannot complete a booking or enqueue a settlement', async () => {
    bookingRow = waitingBooking({ status: 'in_progress' });
    const res = makeRes();
    await verifyBookingOtp(req({ otp: START_OTP }), res);

    expect(res._status).toBe(410);
    expect(res._json.code).toBe('LEGACY_VERIFY_RETIRED');
    expect(captured.some((q) => /UPDATE booking\.bookings/.test(q.sql))).toBe(false);
    expect(captured.some((q) => /INSERT INTO booking\.settlement_outbox/.test(q.sql))).toBe(false);
    expect(captured.some((q) => /commission_amount/.test(q.sql))).toBe(false);
  });
});

describe('G. evaluateFaceEvidence rules (pure policy)', () => {
  const ctx = { assignedProviderId: 'provider-user-1' };

  it('the newest word wins: a recent failure outranks an older pass', async () => {
    process.env.REQUIRE_FACE_VERIFICATION_AT_START = 'true';
    const verdict = evaluateFaceEvidence(
      [
        passedFace({ id: 'face-2', status: 'failed', created_at: new Date() }),
        passedFace({ id: 'face-1' }),
      ],
      ctx
    );
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.code).toBe('FACE_VERIFICATION_FAILED');
  });

  it('mock verdicts are rejected in production', async () => {
    process.env.REQUIRE_FACE_VERIFICATION_AT_START = 'true';
    process.env.NODE_ENV = 'production';
    const verdict = evaluateFaceEvidence([passedFace({ method: 'mock' })], ctx);
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.code).toBe('FACE_VERIFICATION_MOCK_REJECTED');
  });

  it('a manual override is admissible only with a recorded reason', async () => {
    process.env.REQUIRE_FACE_VERIFICATION_AT_START = 'true';
    const anonymous = evaluateFaceEvidence(
      [passedFace({ status: 'manual_override', method: 'manual', override_reason: null })],
      ctx
    );
    expect(anonymous.ok).toBe(false);

    const reasoned = evaluateFaceEvidence(
      [passedFace({ status: 'manual_override', method: 'manual', override_reason: 'device failure, admin verified id' })],
      ctx
    );
    expect(reasoned.ok).toBe(true);
    if (reasoned.ok) expect(reasoned.manualOverride).toBe(true);
  });

  it('evidence cannot be bound when no provider is assigned yet', async () => {
    process.env.REQUIRE_FACE_VERIFICATION_AT_START = 'true';
    const verdict = evaluateFaceEvidence([passedFace()], { assignedProviderId: null });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.code).toBe('PROVIDER_NOT_ASSIGNED');
  });

  it('with the gate switched off, the start still records existing evidence', async () => {
    delete process.env.REQUIRE_FACE_VERIFICATION_AT_START;
    const verdict = evaluateFaceEvidence([passedFace()], ctx);
    expect(verdict.ok).toBe(true);
    if (verdict.ok) {
      expect(verdict.enforced).toBe(false);
      expect(verdict.evidenceId).toBe('face-1');
    }
  });
});

describe('H. the generic status endpoint cannot skip the start gate', () => {
  const statusReq = (user: any, status: string) => ({
    params: { id: 'b-1' }, body: { status }, user,
    headers: { authorization: 'Bearer x' },
  }) as any;

  beforeEach(() => {
    dbState.preReadBooking = { ...dbState.preReadBooking, status: 'arrived' };
  });

  it('the assigned provider cannot walk a booking into in_progress without the OTP gate', async () => {
    const res = makeRes();
    await updateBookingStatus(statusReq({ _id: 'provider-user-1', role: 'provider' }, 'in_progress'), res);

    expect(res._status).toBe(409);
    expect(res._json.code).toBe('START_REQUIRES_VERIFY_OTP');
    expect(atomicStatusTransitionMock).not.toHaveBeenCalled();
  });

  it('a provider who is not the assignee is still stopped by ownership (403), not the gate', async () => {
    getProviderByUserIdMock.mockImplementation(async () => ({ _id: 'prov-DIFFERENT' }));
    const res = makeRes();
    await updateBookingStatus(statusReq({ _id: 'provider-user-9', role: 'provider' }, 'in_progress'), res);

    expect(res._status).toBe(403);
    expect(atomicStatusTransitionMock).not.toHaveBeenCalled();
  });

  it('an admin holding an assigned sub-role keeps the dedicated force-start path', async () => {
    const res = makeRes();
    await updateBookingStatus(
      statusReq({ _id: 'admin-1', role: 'admin', admin_role: 'operations' }, 'in_progress'), res
    );

    expect(res._status).toBe(200);
    expect(atomicStatusTransitionMock).toHaveBeenCalled();
  });

  it('ordinary provider transitions are unaffected', async () => {
    dbState.preReadBooking = { ...dbState.preReadBooking, status: 'on_the_way' };
    const res = makeRes();
    await updateBookingStatus(statusReq({ _id: 'provider-user-1', role: 'provider' }, 'reached'), res);

    expect(res._status).toBe(200);
    expect(atomicStatusTransitionMock).toHaveBeenCalled();
  });
});

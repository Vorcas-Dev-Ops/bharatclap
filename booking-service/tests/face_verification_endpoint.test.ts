/**
 * face_verification_endpoint.test.ts — Phase 3 (PART B.3) internal capture endpoint.
 *
 * Contracts proven at the SQL boundary (harness style: mock getDb +
 * withTransaction + the verifier factory, capture SQL + params):
 *   * The verdict and the provider binding are DERIVED, never taken from the
 *     body: a request body claiming status='passed' / providerId='someone-else'
 *     is ignored — the row-locked booking provider is what lands in the row.
 *   * The verifier's decision is what is written.
 *   * An unavailable verifier writes NOTHING and returns 503.
 *   * A known idempotency key replays the original row (no re-verify, no 2nd
 *     insert) — replay protection.
 *   * Missing provider assignment is refused (409) before verification.
 */

let clientRef: any;
jest.mock('@bharatclap/shared', () => {
  const actual = jest.requireActual('@bharatclap/shared');
  return { ...actual, withTransaction: jest.fn(async (_p: any, fn: (c: any) => Promise<any>) => fn(clientRef)) };
});

jest.mock('../src/config/db', () => ({ __esModule: true, getDb: jest.fn(() => ({})) }));

const verifyMock: jest.Mock = jest.fn();
jest.mock('../src/services/faceVerification/faceVerifierFactory', () => ({
  __esModule: true,
  faceVerificationMode: jest.fn(() => 'vendor'),
  getFaceVerifier: jest.fn(() => ({ verify: (...a: any[]) => verifyMock(...a), method: 'vendor' })),
  resetFaceVerifierCache: jest.fn(),
}));

type Captured = { sql: string; params: any[] };
const captured: Captured[] = [];

let lockedBooking: any = { id: 'b-1', provider_id: 'prov-1', status: 'waiting_start_otp' };
let priorByKey: any = null;      // row returned by the FIRST (pre-read) idempotency SELECT
let raceWinner: any = null;      // row returned by the SECOND (post-insert-conflict) SELECT
let idemSelects = 0;
let insertReturnsId: string | null = 'e-9';

const respond = async (sql: any, params: any[] = []): Promise<any> => {
  captured.push({ sql: String(sql), params });
  const s = String(sql);
  if (/WHERE idempotency_key = \$1/.test(s) && /SELECT/.test(s)) {
    idemSelects += 1;
    const row = idemSelects === 1 ? priorByKey : raceWinner;
    return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
  }
  if (/FROM booking\.bookings/.test(s) && /FOR UPDATE/.test(s)) {
    return { rows: lockedBooking ? [lockedBooking] : [], rowCount: lockedBooking ? 1 : 0 };
  }
  if (/INSERT INTO booking\.booking_face_verifications/.test(s)) {
    return { rows: insertReturnsId ? [{ id: insertReturnsId }] : [], rowCount: insertReturnsId ? 1 : 0 };
  }
  return { rows: [], rowCount: 1 };
};

const fakeClient: any = { query: jest.fn(respond), release: jest.fn() };
clientRef = fakeClient;

import { recordFaceVerification } from '../src/controllers/booking/faceVerificationController';
import { FaceVerificationUnavailableError } from '../src/services/faceVerification/IFaceVerifier';
import { getFaceVerifier } from '../src/services/faceVerification/faceVerifierFactory';
import { internalAuth } from '@bharatclap/shared';

const makeRes = (): any => {
  const r: any = { _status: 200, _json: null as any };
  r.status = (c: number) => { r._status = c; return r; };
  r.json = (b: any) => { r._json = b; return r; };
  return r;
};
const bodyReq = (body: any) => ({ body, headers: {} }) as any;

beforeEach(() => {
  captured.length = 0;
  lockedBooking = { id: 'b-1', provider_id: 'prov-1', status: 'waiting_start_otp' };
  priorByKey = null;
  raceWinner = null;
  idemSelects = 0;
  insertReturnsId = 'e-9';
  verifyMock.mockReset();
  verifyMock.mockResolvedValue({ status: 'passed', livenessPassed: true, method: 'vendor', matchScore: 0.93, captureAgeSeconds: 2, detail: {} });
  (getFaceVerifier as jest.Mock).mockReturnValue({ verify: (...a: any[]) => verifyMock(...a), method: 'vendor' });
  fakeClient.query.mockReset();
  fakeClient.query.mockImplementation(respond);
});

const validBody = () => ({ bookingId: 'b-1', captureRef: 'private://c', captureHash: 'b'.repeat(64), livenessToken: 'lt', requestId: 'r-1' });

describe('A. nothing about the verdict or binding comes from the client', () => {
  it('ignores body status/providerId and writes the verifier verdict + locked provider', async () => {
    const res = makeRes();
    await recordFaceVerification(bodyReq({ ...validBody(), status: 'passed', providerId: 'attacker-prov', matchScore: 1 }), res);

    expect(res._status).toBe(201);
    const insert = captured.find((q) => /INSERT INTO booking\.booking_face_verifications/.test(q.sql))!;
    // params: [booking_id, provider_id, status, method, image_hash, liveness, ...]
    expect(insert.params[1]).toBe('prov-1');   // from the locked booking, not 'attacker-prov'
    expect(insert.params[2]).toBe('passed');   // the verifier's decision
    expect(insert.params[3]).toBe('vendor');   // the verifier's method
    expect(insert.params[4]).toBe('b'.repeat(64)); // server-computed capture hash
  });

  it('records a failed verdict exactly as the verifier returned it', async () => {
    verifyMock.mockResolvedValue({ status: 'failed', livenessPassed: false, method: 'vendor', matchScore: 0.2, failureReason: 'LOW_MATCH', detail: {} });
    const res = makeRes();
    await recordFaceVerification(bodyReq({ ...validBody(), status: 'passed' }), res);
    const insert = captured.find((q) => /INSERT INTO booking\.booking_face_verifications/.test(q.sql))!;
    expect(insert.params[2]).toBe('failed');
    expect(res._json.status).toBe('failed');
  });

  it('rejects a request missing capture fields (400) and runs no verifier', async () => {
    const res = makeRes();
    await recordFaceVerification(bodyReq({ bookingId: 'b-1' }), res);
    expect(res._status).toBe(400);
    expect(verifyMock).not.toHaveBeenCalled();
    expect(captured.length).toBe(0);
  });
});

describe('B. binding and lifecycle guards', () => {
  it('a booking with no assigned provider is refused before verification (409)', async () => {
    lockedBooking = { id: 'b-1', provider_id: null, status: 'waiting_start_otp' };
    const res = makeRes();
    await recordFaceVerification(bodyReq(validBody()), res);
    expect(res._status).toBe(409);
    expect(verifyMock).not.toHaveBeenCalled();
    expect(captured.some((q) => /INSERT INTO booking\.booking_face_verifications/.test(q.sql))).toBe(false);
  });

  it('a missing booking is a 404', async () => {
    lockedBooking = null;
    const res = makeRes();
    await recordFaceVerification(bodyReq(validBody()), res);
    expect(res._status).toBe(404);
  });
});

describe('C. fail-closed when no verifier is usable', () => {
  it('manual mode (null verifier) returns 503 and records nothing', async () => {
    (getFaceVerifier as jest.Mock).mockReturnValueOnce(null);
    const res = makeRes();
    await recordFaceVerification(bodyReq(validBody()), res);
    expect(res._status).toBe(503);
    expect(res._json.code).toBe('FACE_VERIFICATION_MODE_MANUAL');
    expect(captured.some((q) => /INSERT INTO booking\.booking_face_verifications/.test(q.sql))).toBe(false);
  });

  it('a vendor that reports UNAVAILABLE returns 503 and records nothing', async () => {
    verifyMock.mockRejectedValue(new FaceVerificationUnavailableError('not configured', 'FACE_VERIFICATION_NOT_CONFIGURED'));
    const res = makeRes();
    await recordFaceVerification(bodyReq(validBody()), res);
    expect(res._status).toBe(503);
    expect(res._json.code).toBe('FACE_VERIFICATION_NOT_CONFIGURED');
    expect(captured.some((q) => /INSERT INTO booking\.booking_face_verifications/.test(q.sql))).toBe(false);
  });
});

describe('D. replay protection via idempotency key', () => {
  it('a known requestId replays the original row without re-verifying or re-inserting', async () => {
    priorByKey = { id: 'e-original', status: 'passed', method: 'vendor' };
    const res = makeRes();
    await recordFaceVerification(bodyReq(validBody()), res);
    expect(res._status).toBe(200);
    expect(res._json.reused).toBe(true);
    expect(res._json.evidenceId).toBe('e-original');
    expect(verifyMock).not.toHaveBeenCalled();
    expect(captured.some((q) => /INSERT INTO booking\.booking_face_verifications/.test(q.sql))).toBe(false);
  });

  it('a lost insert race replays the winner instead of duplicating', async () => {
    priorByKey = null;                       // pre-read finds nothing → verifier runs
    insertReturnsId = null;                  // ON CONFLICT DO NOTHING matched 0 rows
    raceWinner = { id: 'e-winner', status: 'passed', method: 'vendor' }; // post-insert SELECT finds winner
    const res = makeRes();
    await recordFaceVerification(bodyReq(validBody()), res);
    expect(verifyMock).toHaveBeenCalledTimes(1);
    expect(res._status).toBe(200);
    expect(res._json.reused).toBe(true);
    expect(res._json.evidenceId).toBe('e-winner');
  });
});

describe('E. the capture path is internal-only (unauthenticated callers are rejected)', () => {
  // bookingRoutes mounts POST /internal/face-verifications behind internalAuth;
  // prove that guard refuses a missing / wrong x-internal-service-key BEFORE
  // the controller (which reads no req.user) ever runs.
  const origKey = process.env.INTERNAL_SERVICE_KEY;
  beforeAll(() => { process.env.INTERNAL_SERVICE_KEY = 'test-internal-key'; });
  afterAll(() => { process.env.INTERNAL_SERVICE_KEY = origKey; });

  const runGuard = (headers: any) => {
    let nextCalled = false;
    const res = makeRes();
    internalAuth({ headers } as any, res, () => { nextCalled = true; });
    return { nextCalled, res };
  };

  it('401s and does not proceed without the header', () => {
    const { nextCalled, res } = runGuard({});
    expect(nextCalled).toBe(false);
    expect(res._status).toBe(401);
  });

  it('401s on a wrong key, proceeds only on the exact key', () => {
    expect(runGuard({ 'x-internal-service-key': 'nope' }).nextCalled).toBe(false);
    expect(runGuard({ 'x-internal-service-key': 'test-internal-key' }).nextCalled).toBe(true);
  });
});

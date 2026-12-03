/**
 * face_verifier.test.ts — Phase 3 (PART B) verifier abstraction contracts.
 *
 *   * MockFaceVerifier satisfies nothing in production (throws), and only
 *     passes in dev when a capture + liveness are present.
 *   * VendorFaceVerifier FAILS CLOSED without a configured endpoint/key/
 *     transport — it never fabricates a match. A pass requires a 2xx with a
 *     server-confirmed liveness AND a score at/above the threshold; low score
 *     or failed liveness is a 'failed' result; a non-2xx is 'unavailable'.
 *   * The factory returns null in manual mode and defaults vendor-in-prod.
 */

import { MockFaceVerifier } from '../src/services/faceVerification/MockFaceVerifier';
import { VendorFaceVerifier } from '../src/services/faceVerification/VendorFaceVerifier';
import { FaceVerificationUnavailableError, FaceVerificationRequest } from '../src/services/faceVerification/IFaceVerifier';
import { faceVerificationMode, getFaceVerifier, resetFaceVerifierCache } from '../src/services/faceVerification/faceVerifierFactory';

const baseReq = (over: Partial<FaceVerificationRequest> = {}): FaceVerificationRequest => ({
  bookingId: 'b-1',
  providerId: 'prov-1',
  captureRef: 'private://capture/abc',
  captureHash: 'a'.repeat(64),
  livenessToken: 'live-token',
  consentAt: new Date(),
  requestId: 'r-1',
  ...over,
});

describe('A. MockFaceVerifier is a dev convenience only', () => {
  it('refuses to run in production', async () => {
    const v = new MockFaceVerifier(true);
    await expect(v.verify(baseReq())).rejects.toBeInstanceOf(FaceVerificationUnavailableError);
  });

  it('passes in dev when capture + liveness are present', async () => {
    const v = new MockFaceVerifier(false);
    const r = await v.verify(baseReq());
    expect(r.status).toBe('passed');
    expect(r.method).toBe('mock');
    expect(r.livenessPassed).toBe(true);
  });

  it('fails in dev on a missing capture or missing liveness', async () => {
    const v = new MockFaceVerifier(false);
    expect((await v.verify(baseReq({ captureHash: '' }))).failureReason).toBe('NO_CAPTURE');
    expect((await v.verify(baseReq({ livenessToken: null }))).failureReason).toBe('NO_LIVENESS');
  });
});

describe('B. VendorFaceVerifier fails closed, never fabricates', () => {
  it('throws NOT_CONFIGURED when endpoint/key/transport are absent', async () => {
    const v = new VendorFaceVerifier({ endpoint: undefined, apiKey: undefined, http: undefined });
    const err: any = await v.verify(baseReq()).catch((e) => e);
    expect(err).toBeInstanceOf(FaceVerificationUnavailableError);
    expect(err.code).toBe('FACE_VERIFICATION_NOT_CONFIGURED');
  });

  const configured = (data: any, status = 200) =>
    new VendorFaceVerifier({
      endpoint: 'https://vendor.example/verify',
      apiKey: 'secret',
      threshold: 0.8,
      http: { post: async () => ({ status, data }) },
    });

  it('passes only on score >= threshold AND server liveness true', async () => {
    const r = await configured({ matchScore: 0.95, liveness: true, provider: 'vendx' }).verify(baseReq());
    expect(r.status).toBe('passed');
    expect(r.method).toBe('vendor');
    expect(r.matchScore).toBe(0.95);
    expect(r.livenessPassed).toBe(true);
  });

  it('a good score with failed liveness is a LIVENESS_FAILED result, not a pass', async () => {
    const r = await configured({ matchScore: 0.99, liveness: false }).verify(baseReq());
    expect(r.status).toBe('failed');
    expect(r.failureReason).toBe('LIVENESS_FAILED');
  });

  it('a true liveness with a low score is LOW_MATCH', async () => {
    const r = await configured({ matchScore: 0.4, liveness: true }).verify(baseReq());
    expect(r.status).toBe('failed');
    expect(r.failureReason).toBe('LOW_MATCH');
  });

  it('a non-2xx response is UNAVAILABLE (no verification happened), not a fail', async () => {
    const err: any = await configured({ matchScore: 0.99, liveness: true }, 500).verify(baseReq()).catch((e) => e);
    expect(err).toBeInstanceOf(FaceVerificationUnavailableError);
    expect(err.code).toBe('FACE_VERIFICATION_UNAVAILABLE');
  });
});

describe('C. factory mode selection', () => {
  const original = process.env.FACE_VERIFICATION_MODE;
  const originalEnv = process.env.NODE_ENV;
  afterEach(() => {
    process.env.FACE_VERIFICATION_MODE = original;
    process.env.NODE_ENV = originalEnv;
    resetFaceVerifierCache();
  });

  it('manual mode has no automated verifier (null)', () => {
    process.env.FACE_VERIFICATION_MODE = 'manual';
    resetFaceVerifierCache();
    expect(faceVerificationMode()).toBe('manual');
    expect(getFaceVerifier({ force: true })).toBeNull();
  });

  it('defaults to vendor in production, mock otherwise', () => {
    delete process.env.FACE_VERIFICATION_MODE;
    process.env.NODE_ENV = 'production';
    expect(faceVerificationMode()).toBe('vendor');
    process.env.NODE_ENV = 'test';
    expect(faceVerificationMode()).toBe('mock');
  });
});

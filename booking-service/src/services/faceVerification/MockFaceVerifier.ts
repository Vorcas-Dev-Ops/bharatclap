/**
 * MockFaceVerifier.ts — development-only verifier.
 *
 * It exists so the whole capture → evidence → start-gate pipeline can be
 * exercised without a biometric vendor. It is deliberately useless in
 * production: `verify()` throws unless NODE_ENV is non-production, so a dev
 * convenience can never satisfy the real start gate. The downstream policy
 * (startVerificationPolicy) ALSO rejects `method='mock'` evidence in prod —
 * this is defence in depth, not the only guard.
 */

import {
  IFaceVerifier,
  FaceVerificationRequest,
  FaceVerificationResult,
  FaceVerificationUnavailableError,
} from './IFaceVerifier';

export class MockFaceVerifier implements IFaceVerifier {
  readonly method = 'mock' as const;

  private readonly production: boolean;

  constructor(production: boolean = process.env.NODE_ENV === 'production') {
    this.production = production;
  }

  async verify(req: FaceVerificationRequest): Promise<FaceVerificationResult> {
    if (this.production) {
      throw new FaceVerificationUnavailableError(
        'Mock face verification is disabled in production.',
        'FACE_VERIFICATION_UNAVAILABLE'
      );
    }

    // Non-deterministic only in the sense that a clearly-empty capture fails,
    // so tests can drive both branches without a real vendor.
    const hasCapture = typeof req.captureHash === 'string' && req.captureHash.length > 0;
    const liveness = Boolean(req.livenessToken);

    if (!hasCapture || !liveness) {
      return {
        status: 'failed',
        livenessPassed: false,
        method: 'mock',
        matchScore: null,
        captureAgeSeconds: 0,
        failureReason: !hasCapture ? 'NO_CAPTURE' : 'NO_LIVENESS',
        detail: { mock: true },
      };
    }

    return {
      status: 'passed',
      livenessPassed: true,
      method: 'mock',
      matchScore: 1,
      captureAgeSeconds: 0,
      failureReason: null,
      detail: { mock: true },
    };
  }
}

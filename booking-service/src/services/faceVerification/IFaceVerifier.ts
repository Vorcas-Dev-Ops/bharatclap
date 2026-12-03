/**
 * IFaceVerifier.ts — Phase 3 (PART B) provider-independent face-verification contract.
 *
 * Trust boundary (the whole point of this module):
 *   * The Flutter client NEVER asserts that a face check passed. It can only
 *     hand a capture over to the server; the SERVER decides the outcome by
 *     running a verifier. A `passed` result therefore always originates from
 *     server-side verification or an authorized admin override — never from a
 *     request body field.
 *   * A verifier is a pluggable adapter (mirrors IRoutingProvider): a dev-only
 *     MockFaceVerifier and a production VendorFaceVerifier that FAILS CLOSED
 *     when no real vendor is configured. There is deliberately no path that
 *     fabricates a biometric match.
 *
 * The contracts here carry the booking+provider binding, freshness (capture
 * age), liveness and an idempotency/replay token so the same submission cannot
 * be counted twice.
 */

export type FaceVerifierMethod = 'mock' | 'vendor' | 'manual';

/** What the pipeline hands a verifier. Note the ABSENCE of any caller-supplied
 *  status/score — those are outputs, never inputs. */
export interface FaceVerificationRequest {
  /** The booking this capture is for. The verifier must bind the pass to it. */
  bookingId: string;
  /** The provider CURRENTLY assigned to the booking (resolved server-side). */
  providerId: string;
  /** Opaque reference/token for the stored capture. Never a public URL and
   *  never the raw image; the verifier resolves it against private storage. */
  captureRef: string;
  /** SHA-256 of the capture bytes, computed server-side. Stored on the audit
   *  row so the same image can be recognised without keeping the image. */
  captureHash: string;
  /** On-device liveness token. NOT a security boundary: a production
   *  verifier must re-confirm liveness itself; a pass without server liveness
   *  is rejected by the policy downstream. */
  livenessToken?: string | null;
  /** ISO consent timestamp captured at the moment of scan (PART C). */
  consentAt?: string | Date | null;
  /** Caller-supplied idempotency/replay token for THIS submission attempt. */
  requestId: string;
}

export type FaceVerificationStatus = 'passed' | 'failed';

/** What a verifier returns. `livenessPassed` MUST reflect a SERVER-confirmed
 *  liveness check, not merely the client token. */
export interface FaceVerificationResult {
  status: FaceVerificationStatus;
  livenessPassed: boolean;
  method: FaceVerifierMethod;
  /** 0..1 vendor confidence, when the method produces one. Never fabricated. */
  matchScore?: number | null;
  /** Age of the capture in seconds at evaluation time, if known. */
  captureAgeSeconds?: number | null;
  /** Structured reason when status is 'failed'. */
  failureReason?: string | null;
  /** Vendor/adapter-specific detail persisted on the audit row (JSON-safe). */
  detail?: Record<string, unknown> | null;
}

/** Thrown when NO usable verifier is available in this deployment (e.g. mock
 *  in production, or vendor mode without credentials). The caller must treat
 *  this as "verification could not be performed" — NEVER as a pass. */
export class FaceVerificationUnavailableError extends Error {
  readonly code: 'FACE_VERIFICATION_UNAVAILABLE' | 'FACE_VERIFICATION_NOT_CONFIGURED';
  constructor(
    message: string,
    code: 'FACE_VERIFICATION_UNAVAILABLE' | 'FACE_VERIFICATION_NOT_CONFIGURED' = 'FACE_VERIFICATION_UNAVAILABLE'
  ) {
    super(message);
    this.name = 'FaceVerificationUnavailableError';
    this.code = code;
  }
}

export interface IFaceVerifier {
  readonly method: FaceVerifierMethod;
  verify(req: FaceVerificationRequest): Promise<FaceVerificationResult>;
}

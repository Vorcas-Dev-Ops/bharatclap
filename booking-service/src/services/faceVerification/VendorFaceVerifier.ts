/**
 * VendorFaceVerifier.ts — the production adapter.
 *
 * IMPORTANT HONESTY NOTE: this is a thin, provider-agnostic HTTP adapter. It
 * does NOT ship with, emulate, or pretend to integrate any specific biometric
 * vendor. Until a real vendor is configured (endpoint + API key + expected
 * payload shape) it FAILS CLOSED: `verify()` throws
 * FaceVerificationUnavailableError('FACE_VERIFICATION_NOT_CONFIGURED') and the
 * caller records that verification could not be performed. There is no code
 * path here that returns a `passed` result without a positive, authenticated
 * response from the configured vendor.
 *
 * Design contract with the vendor (must all hold for a pass):
 *   * HTTP 2xx AND a JSON body;
 *   * body.matchScore is a finite number >= FACE_VERIFICATION_MATCH_THRESHOLD;
 *   * body.liveness === true (server-confirmed liveness, not the client token).
 * Anything else — non-2xx, timeout, malformed body, low score, liveness false
 * — is a `failed` result. A thrown network/config error is NOT a failure
 * result; it means "no verification happened" and must never be treated as
 * either a pass or a permanent fail.
 */

import {
  IFaceVerifier,
  FaceVerificationRequest,
  FaceVerificationResult,
  FaceVerificationUnavailableError,
} from './IFaceVerifier';

/** Minimal injectable HTTP shape so tests need no network and no axios import. */
export interface VendorHttpClient {
  post(
    url: string,
    body: unknown,
    config: { headers: Record<string, string>; timeout: number }
  ): Promise<{ status: number; data: any }>;
}

const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_THRESHOLD = 0.8;

export class VendorFaceVerifier implements IFaceVerifier {
  readonly method = 'vendor' as const;

  private readonly endpoint?: string;
  private readonly apiKey?: string;
  private readonly threshold: number;
  private readonly timeoutMs: number;
  private readonly http?: VendorHttpClient;

  constructor(deps: {
    http?: VendorHttpClient;
    endpoint?: string;
    apiKey?: string;
    threshold?: number;
    timeoutMs?: number;
  } = {}) {
    this.endpoint = (deps.endpoint ?? process.env.FACE_VERIFICATION_VENDOR_ENDPOINT ?? '').trim() || undefined;
    this.apiKey = (deps.apiKey ?? process.env.FACE_VERIFICATION_VENDOR_API_KEY ?? '').trim() || undefined;
    this.threshold = deps.threshold ?? (Number(process.env.FACE_VERIFICATION_MATCH_THRESHOLD) || DEFAULT_THRESHOLD);
    this.timeoutMs = deps.timeoutMs ?? (Number(process.env.FACE_VERIFICATION_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS);
    this.http = deps.http;
  }

  /** True only when a real vendor endpoint + credential + transport are all
   *  present. When false, verification is UNAVAILABLE, never fabricated. */
  isConfigured(): boolean {
    return Boolean(this.endpoint && this.apiKey && this.http);
  }

  async verify(req: FaceVerificationRequest): Promise<FaceVerificationResult> {
    if (!this.isConfigured()) {
      throw new FaceVerificationUnavailableError(
        'Vendor face verification is not configured; refusing to fabricate a result.',
        'FACE_VERIFICATION_NOT_CONFIGURED'
      );
    }

    const res = await this.http!.post(
      this.endpoint!,
      {
        bookingId: req.bookingId,
        providerId: req.providerId,
        captureRef: req.captureRef,
        captureHash: req.captureHash,
        clientLivenessToken: req.livenessToken ?? null,
      },
      {
        headers: { 'X-Api-Key': this.apiKey!, 'Content-Type': 'application/json' },
        timeout: this.timeoutMs,
      }
    );

    const ok = res && res.status >= 200 && res.status < 300 && res.data && typeof res.data === 'object';
    if (!ok) {
      // Ambiguous / transport-level problem: no usable verification happened.
      throw new FaceVerificationUnavailableError(
        `Vendor returned an unusable response (status ${res ? res.status : 'none'}).`,
        'FACE_VERIFICATION_UNAVAILABLE'
      );
    }

    const data = res.data;
    const rawScore = Number(data.matchScore);
    const matchScore = Number.isFinite(rawScore) ? rawScore : null;
    const livenessPassed = data.liveness === true;
    const passed = matchScore !== null && matchScore >= this.threshold && livenessPassed;

    return {
      status: passed ? 'passed' : 'failed',
      livenessPassed,
      method: 'vendor',
      matchScore,
      captureAgeSeconds: Number.isFinite(Number(data.captureAgeSeconds)) ? Number(data.captureAgeSeconds) : null,
      failureReason: passed ? null : (!livenessPassed ? 'LIVENESS_FAILED' : matchScore === null ? 'NO_SCORE' : 'LOW_MATCH'),
      detail: { vendor: data.provider ?? null, requestId: req.requestId },
    };
  }
}

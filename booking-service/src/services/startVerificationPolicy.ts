/**
 * startVerificationPolicy.ts
 *
 * Server-side rules behind the start-of-service gate (migration 065).
 *
 * Trust boundary: a caller NEVER asserts that a face check passed. The only
 * accepted proof is an append-only row written by the verification pipeline
 * into `booking.booking_face_verifications` (that table carries an
 * immutability trigger, so a pass cannot be edited after the fact). This
 * module decides whether such a row is good evidence for THIS start attempt;
 * it owns no database access so the rules stay unit-testable.
 *
 * Binding / freshness follow audit decision D4:
 *   * evidence is bound to (booking, provider) — a reassignment always
 *     invalidates a pass captured for the previous provider;
 *   * evidence is fresh for the OTP window (15 min) and single-use — the
 *     consuming transition stamps bookings.face_verification_id and flips the
 *     status, so a replay can never reuse it.
 *
 * Rollout: the gate is switched on with REQUIRE_FACE_VERIFICATION_AT_START
 * (off by default until the capture endpoint ships), so flipping the COD/OTP
 * hardening and the biometric rollout stay independently deployable.
 */

export type FaceEvidenceRow = {
  id: string;
  provider_id: string | null;
  status: string;                 // 'passed' | 'failed' | 'manual_override'
  method: string;                 // 'vendor' | 'mock' | 'manual'
  liveness_passed: boolean | null;
  override_reason?: string | null;
  created_at: string | Date;
};

export type FaceEvidenceContext = {
  /** The provider currently assigned to the booking (row-locked value). */
  assignedProviderId: string | null;
  now?: Date;
};

export type FaceVerdict =
  | {
      ok: true;
      enforced: boolean;
      evidenceId: string | null;
      method: string | null;
      at: Date | null;
      manualOverride: boolean;
    }
  | {
      ok: false;
      code:
        | 'FACE_VERIFICATION_REQUIRED'
        | 'FACE_VERIFICATION_PROVIDER_MISMATCH'
        | 'FACE_VERIFICATION_FAILED'
        | 'FACE_VERIFICATION_EXPIRED'
        | 'FACE_VERIFICATION_NOT_PASSED'
        | 'FACE_VERIFICATION_MOCK_REJECTED'
        | 'PROVIDER_NOT_ASSIGNED';
      message: string;
    };

const DEFAULT_TTL_MS = 15 * 60 * 1000; // matches OTP_EXPIRY_MINUTES

/** Is the start gate switched on for this deployment? */
export const faceGateEnabled = (): boolean =>
  process.env.REQUIRE_FACE_VERIFICATION_AT_START === 'true';

export const faceEvidenceTtlMs = (): number => {
  const raw = Number(process.env.FACE_VERIFICATION_TTL_SECONDS);
  return Number.isFinite(raw) && raw > 0 ? raw * 1000 : DEFAULT_TTL_MS;
};

const isProductionLike = (): boolean => process.env.NODE_ENV === 'production';

/**
 * Mock verdicts are a development convenience only: they must never satisfy
 * the gate in production, otherwise the whole start gate becomes forgeable by
 * whoever can reach the dev verifier.
 */
const isUsableMethod = (row: FaceEvidenceRow): boolean => {
  if (row.method === 'mock' && isProductionLike()) return false;
  return true;
};

/**
 * Evaluate the newest evidence for a booking. `rows` MUST come back ordered
 * newest-first (the repository query does that); the latest word wins, so an
 * older pass cannot outrank a more recent failure.
 */
export const evaluateFaceEvidence = (
  rows: FaceEvidenceRow[],
  ctx: FaceEvidenceContext
): FaceVerdict => {
  const enforced = faceGateEnabled();

  if (!enforced) {
    // Gate not yet switched on: record whatever evidence exists (so the audit
    // trail starts accumulating) but do not block the start.
    const newest = rows.filter(isUsableMethod)[0];
    return {
      ok: true,
      enforced: false,
      evidenceId: newest ? String(newest.id) : null,
      method: newest ? newest.method : null,
      at: newest ? new Date(newest.created_at) : null,
      manualOverride: newest?.status === 'manual_override',
    };
  }

  if (!ctx.assignedProviderId) {
    return {
      ok: false,
      code: 'PROVIDER_NOT_ASSIGNED',
      message: 'A provider must be assigned before the service can be started.',
    };
  }

  const newest = rows[0];
  if (!newest) {
    return {
      ok: false,
      code: 'FACE_VERIFICATION_REQUIRED',
      message: 'Face verification is required before the service can be started.',
    };
  }

  if (!isUsableMethod(newest)) {
    return {
      ok: false,
      code: 'FACE_VERIFICATION_MOCK_REJECTED',
      message: 'Mock face verification is not accepted in production.',
    };
  }

  if (newest.status === 'failed') {
    return {
      ok: false,
      code: 'FACE_VERIFICATION_FAILED',
      message: 'The latest face verification failed. Please capture again.',
    };
  }

  // Binding: a pass belongs to the provider who captured it.
  if (String(newest.provider_id ?? '') !== String(ctx.assignedProviderId)) {
    return {
      ok: false,
      code: 'FACE_VERIFICATION_PROVIDER_MISMATCH',
      message: 'Face verification was captured for a different provider.',
    };
  }

  // Freshness.
  const at = new Date(newest.created_at).getTime();
  if (!Number.isFinite(at)) {
    return {
      ok: false,
      code: 'FACE_VERIFICATION_NOT_PASSED',
      message: 'Face verification evidence is unreadable.',
    };
  }
  const now = (ctx.now ?? new Date()).getTime();
  if (now - at > faceEvidenceTtlMs()) {
    return {
      ok: false,
      code: 'FACE_VERIFICATION_EXPIRED',
      message: 'Face verification is too old. Please capture again.',
    };
  }

  if (newest.status === 'passed') {
    if (newest.liveness_passed !== true) {
      return {
        ok: false,
        code: 'FACE_VERIFICATION_NOT_PASSED',
        message: 'Face verification did not include a successful liveness check.',
      };
    }
    return {
      ok: true,
      enforced: true,
      evidenceId: String(newest.id),
      method: newest.method,
      at: new Date(newest.created_at),
      manualOverride: false,
    };
  }

  if (newest.status === 'manual_override') {
    // An override is admissible, but never anonymously: it must carry a reason.
    if (!newest.override_reason || !String(newest.override_reason).trim()) {
      return {
        ok: false,
        code: 'FACE_VERIFICATION_NOT_PASSED',
        message: 'Manual face override is missing its recorded reason.',
      };
    }
    return {
      ok: true,
      enforced: true,
      evidenceId: String(newest.id),
      method: newest.method,
      at: new Date(newest.created_at),
      manualOverride: true,
    };
  }

  return {
    ok: false,
    code: 'FACE_VERIFICATION_NOT_PASSED',
    message: 'No acceptable face verification evidence found.',
  };
};

/**
 * The row-locked booking columns are the authority on "has this booking
 * already been started"; the evidence table is append-only and is not
 * rewritten by the transition.
 */
export const START_OTP_EXPECTED_STATUS = 'waiting_start_otp';

export const ALREADY_STARTED_STATUSES = [
  'in_progress',
  'waiting_end_otp',
  'service_completed',
  'completed',
  'rated',
];

/**
 * faceVerificationController.ts — Phase 3 (PART B.3/B.4) internal capture endpoint.
 *
   * Route (mounted under internalAuth in bookingRoutes):
 *   POST /api/bookings/internal/face-verifications
 *
 * Trust model, stated plainly:
 *   * This endpoint is reachable ONLY with a valid x-internal-service-key. The
 *     Flutter app never calls it and never writes the evidence table directly.
 *   * The caller supplies a CAPTURE (bookingId + captureRef + captureHash +
 *     optional liveness token / consent / idempotency key). It NEVER supplies
 *     status, providerId or matchScore — those are derived here: the provider
 *     from the row-locked booking, the verdict from the server-side verifier.
 *   * If no verifier is usable (manual mode, or mock-in-production, or vendor
 *     without credentials) the request fails CLOSED with 503 and writes
 *     NOTHING. An unavailable verification is never recorded as a pass.
 *   * A retried idempotency key replays the original decision instead of
 *     re-running the vendor or double-counting the capture.
 */

import { Request, Response } from 'express';
import { getDb } from '../../config/db';
import { withTransaction } from '@bharatclap/shared';
import { faceEvidenceTtlMs } from '../../services/startVerificationPolicy';
import { getFaceVerifier } from '../../services/faceVerification/faceVerifierFactory';
import { FaceVerificationUnavailableError, FaceVerificationResult } from '../../services/faceVerification/IFaceVerifier';

type RecordOutcome =
  | { kind: 'recorded'; evidenceId: string; reused: boolean; status: string; method: string }
  | { kind: 'no_booking' }
  | { kind: 'provider_not_assigned' }
  | { kind: 'unavailable'; code: string; message: string }
  | { kind: 'conflict' };

const retentionExpiresAt = (): Date | null => {
  const raw = Number(process.env.FACE_VERIFICATION_RETENTION_DAYS);
  const days = Number.isFinite(raw) && raw > 0 ? raw : 30;
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000);
};

// @desc    Record a server-verified face check for a booking's assigned provider.
// @route   POST /api/bookings/internal/face-verifications
// @access  Internal (x-internal-service-key)
export const recordFaceVerification = async (req: Request, res: Response): Promise<void> => {
  try {
    const bookingId = String(req.body?.bookingId || '').trim();
    const captureRef = String(req.body?.captureRef || '').trim();
    const captureHash = String(req.body?.captureHash || '').trim();
    const requestId = req.body?.requestId ? String(req.body.requestId).trim() : null;
    const livenessToken = req.body?.livenessToken ? String(req.body.livenessToken) : null;
    const consentAt = req.body?.consentAt ? new Date(req.body.consentAt) : new Date();

    if (!bookingId || !captureRef || !captureHash) {
      res.status(400).json({ message: 'bookingId, captureRef and captureHash are required' });
      return;
    }

    const db = getDb();
    const outcome: RecordOutcome = await withTransaction(db, async (client: any) => {
      // Replay protection first: a known idempotency key returns its decision
      // without touching the vendor again.
      if (requestId) {
        const prior = await client.query(
          `SELECT id, status, method FROM booking.booking_face_verifications
            WHERE idempotency_key = $1 LIMIT 1`,
          [requestId]
        );
        if (prior.rows[0]) {
          return {
            kind: 'recorded',
            evidenceId: String(prior.rows[0].id),
            reused: true,
            status: prior.rows[0].status,
            method: prior.rows[0].method,
          };
        }
      }

      // The provider binding comes from the row-locked booking, never the body.
      const bookingRes = await client.query(
        `SELECT id, provider_id, status FROM booking.bookings WHERE id = $1 FOR UPDATE`,
        [bookingId]
      );
      const booking = bookingRes.rows[0];
      if (!booking) return { kind: 'no_booking' };
      if (!booking.provider_id) return { kind: 'provider_not_assigned' };

      const verifier = getFaceVerifier();
      if (!verifier) {
        return {
          kind: 'unavailable',
          code: 'FACE_VERIFICATION_MODE_MANUAL',
          message: 'Automated face verification is disabled in manual mode.',
        };
      }

      let result: FaceVerificationResult;
      try {
        result = await verifier.verify({
          bookingId: String(booking.id),
          providerId: String(booking.provider_id),
          captureRef,
          captureHash,
          livenessToken,
          consentAt,
          requestId: requestId || String(booking.id),
        });
      } catch (err: any) {
        if (err instanceof FaceVerificationUnavailableError) {
          return { kind: 'unavailable', code: err.code, message: err.message };
        }
        throw err;
      }

      // Freshness horizon mirrors the OTP window so a pass cannot pre-date its
      // start attempt by more than the gate would allow.
      const expires = retentionExpiresAt();

      const insertRes = await client.query(
        `INSERT INTO booking.booking_face_verifications
           (booking_id, provider_id, status, method, image_hash, liveness_passed,
            capture_age_seconds, actor_id, override_reason, detail,
            capture_ref, match_score, consent_at, retention_expires_at, idempotency_key)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
         ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
         RETURNING id`,
        [
          booking.id,
          booking.provider_id,
          result.status,
          result.method,
          captureHash,
          result.livenessPassed,
          result.captureAgeSeconds ?? Math.floor((Date.now() - new Date(consentAt).getTime()) / 1000),
          null,
          null,
          JSON.stringify({ ...(result.detail || {}), failureReason: result.failureReason ?? null, freshnessMs: faceEvidenceTtlMs() }),
          captureRef,
          result.matchScore ?? null,
          consentAt,
          expires,
          requestId,
        ]
      );

      if (insertRes.rows[0]) {
        await client.query(
          `INSERT INTO booking.booking_activities (booking_id, action, actor, details)
           VALUES ($1, $2, $3, $4)`,
          [booking.id, result.status === 'passed' ? 'FACE_VERIFICATION_PASSED' : 'FACE_VERIFICATION_FAILED', 'system',
            JSON.stringify({ method: result.method, evidenceId: String(insertRes.rows[0].id), failureReason: result.failureReason ?? null })]
        );
        return {
          kind: 'recorded',
          evidenceId: String(insertRes.rows[0].id),
          reused: false,
          status: result.status,
          method: result.method,
        };
      }

      // Lost an idempotency race: replay the winning row.
      if (requestId) {
        const winner = await client.query(
          `SELECT id, status, method FROM booking.booking_face_verifications WHERE idempotency_key = $1 LIMIT 1`,
          [requestId]
        );
        if (winner.rows[0]) {
          return {
            kind: 'recorded',
            evidenceId: String(winner.rows[0].id),
            reused: true,
            status: winner.rows[0].status,
            method: winner.rows[0].method,
          };
        }
      }
      return { kind: 'conflict' };
    });

    switch (outcome.kind) {
      case 'recorded':
        res.status(outcome.reused ? 200 : 201).json({
          evidenceId: outcome.evidenceId,
          status: outcome.status,
          method: outcome.method,
          reused: outcome.reused,
        });
        return;
      case 'no_booking':
        res.status(404).json({ message: 'Booking not found' });
        return;
      case 'provider_not_assigned':
        res.status(409).json({ code: 'PROVIDER_NOT_ASSIGNED', message: 'Assign a provider before face verification.' });
        return;
      case 'unavailable':
        // Fail closed: no verification performed, nothing recorded.
        res.status(503).json({ code: outcome.code, message: outcome.message });
        return;
      case 'conflict':
      default:
        res.status(409).json({ code: 'FACE_VERIFICATION_CONFLICT', message: 'Could not record the verification; retry.' });
        return;
    }
  } catch (err) {
    // A verifier that throws for a reason other than "unavailable" must NOT be
    // turned into a silent pass; surface it as a 503 (unavailable).
    res.status(503).json({ code: 'FACE_VERIFICATION_ERROR', message: 'Face verification could not be performed.' });
  }
};

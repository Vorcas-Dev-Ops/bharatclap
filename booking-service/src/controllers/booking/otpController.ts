import { Response } from 'express';
import { AuthRequest } from '../../middleware/authMiddleware';
import { getDb } from '../../config/db';
import { BookingRepository, mapBookingRow } from '../../repositories/bookingRepository';
import { logBookingActivity } from '../../utils/activityLogger';
import { PaymentCollectionAuditRepository } from '../../repositories/paymentCollectionAuditRepository';
import { CouponRedemptionRepository } from '../../repositories/couponRedemptionRepository';
import { BookingAmendmentRepository } from '../../repositories/bookingAmendmentRepository';
import crypto from 'crypto';
import axios from 'axios';
import { withTransaction } from '@bharatclap/shared';
import {
  ALREADY_STARTED_STATUSES,
  START_OTP_EXPECTED_STATUS,
  evaluateFaceEvidence,
  type FaceEvidenceRow,
} from '../../services/startVerificationPolicy';
import {
  getUsersBatch,
  getProvidersBatch,
  getActiveMembershipFeatures,
  sendNotification,
  sendProviderNotification,
  enqueueSmsNotification,
  emitSocketEvent,
} from '../../utils/internalApi';

const OTP_EXPIRY_MINUTES = Number(process.env.OTP_EXPIRY_MINUTES) || 15;
const OTP_MAX_ATTEMPTS = Number(process.env.OTP_MAX_ATTEMPTS) || 5;

const generate6DigitOtp = (): string => {
  return crypto.randomInt(100000, 999999).toString();
};

const hashOtp = (otp: string): string =>
  crypto.createHash('sha256').update(otp).digest('hex');

const safeCompareHashes = (storedHash?: string | null, candidateHash?: string | null): boolean => {
  if (!storedHash || !candidateHash) return false;
  try {
    const a = Buffer.from(storedHash, 'hex');
    const b = Buffer.from(candidateHash, 'hex');
    if (a.length !== b.length || a.length !== 32) return false;
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
};

const sendOtpToCustomer = async (booking: any, otp: string, type: 'start' | 'end') => {
  try {
    const users = await getUsersBatch([booking.user_id.toString()]);
    const customer = users.length > 0 ? users[0] : null;

    if (!customer) {
      console.error('[OTP SEND] Customer not found for booking:', booking.id);
      return;
    }

    const customerName = customer.name || 'Valued Customer';
    const title = type === 'start' ? 'Start OTP for BharatClap Service' : 'End OTP for BharatClap Service';
    const body = type === 'start'
      ? `Hello ${customerName}, your Start OTP is ${otp}. Share this with the provider ONLY when they arrive and are ready to start the service.`
      : `Hello ${customerName}, your End OTP is ${otp}. Share this with the provider ONLY when the service is fully completed to your satisfaction.`;

    await sendNotification(booking.user_id.toString(), title, body, 'booking_alert', { booking_id: booking.id });

    if (customer.phone) {
      await enqueueSmsNotification(customer.phone, title, body);
    }
  } catch (error: any) {
    console.error('[OTP SEND] Error sending OTP:', error.message);
  }
};

/**
 * bookings.provider_id is the assigned professional's AUTH-USER id, not the
 * provider-profile id. Face evidence uses the same binding, so authorization
 * must compare the verified principal directly with the locked booking row.
 *
 * Returns { ok: false } after writing the error response, so callers just stop.
 */
const checkProviderAuth = (
  req: AuthRequest,
  booking: any,
  res: Response
): { ok: boolean; providerId: string | null } => {
  const role = String(req.user?.role || '').toLowerCase();
  const userId = String(req.user?._id || '').trim();
  if (role !== 'provider') {
    res.status(403).json({ message: 'Not authorized: Provider OTP endpoints require the assigned provider. Administrative overrides must use the audited override workflow.' });
    return { ok: false, providerId: null };
  }
  if (!userId || !booking.provider_id || String(booking.provider_id) !== userId) {
    res.status(403).json({ message: 'Not authorized: You are not the assigned provider for this booking' });
    return { ok: false, providerId: null };
  }

  return { ok: true, providerId: userId };
};

/**
 * Write a booking_activities row INSIDE an open transaction, so verification
 * evidence and its audit entry commit or roll back together (the pool-based
 * logBookingActivity would land outside the transaction).
 */
const insertActivityInTx = async (
  client: any,
  bookingRowId: string,
  action: string,
  actor: 'customer' | 'provider' | 'admin' | 'system',
  actorId: string | undefined,
  details?: any
): Promise<void> => {
  const detailsObj = details ? { ...details } : {};
  if (actorId) detailsObj.actor_id = actorId;
  await client.query(
    `INSERT INTO booking.booking_activities (booking_id, action, actor, details)
     VALUES ($1, $2, $3, $4)`,
    [bookingRowId, action, actor, JSON.stringify(detailsObj)]
  );
};

// @desc    Start service - Generate Start OTP
// @route   POST /api/bookings/:id/start-service
// @access  Private (Provider)
export const startService = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const booking = await BookingRepository.findById(req.params.id);
    if (!booking) {
      res.status(404).json({ message: 'Booking not found' });
      return;
    }

    const auth = await checkProviderAuth(req, booking, res);
    if (!auth.ok) return;

    const GRACE_PERIOD_MS = 60 * 60 * 1000;
    const db = getDb();
    const validStartStatuses = ['accepted', 'confirmed', 'ready_confirmed', 'on_the_way', 'arrived', 'reached', 'waiting_start_otp'];

    // Serialize OTP issuance (Phase 2.1 A.4): the row is locked FOR UPDATE and
    // the write is guarded by the status read under that lock, so two
    // concurrent start-service calls cannot both mint an OTP or clobber each
    // other's hash/expiration. Outcomes are RETURNED, never thrown, because
    // withTransaction replays a thrown body through withPgRetry.
    type StartIssue =
      | { kind: 'not_found' }
      | { kind: 'already'; status: string }
      | { kind: 'expired' }
      | { kind: 'bad_state'; status: string }
      | { kind: 'issued'; row: any; otp: string };

    const result: StartIssue = await withTransaction(db, async (client) => {
      const locked = await client.query(
        `SELECT * FROM booking.bookings
          WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1 OR booking_id = $1)
            AND deleted_at IS NULL
            AND provider_id::text = $2
          FOR UPDATE`,
        [String(req.params.id), auth.providerId]
      );
      const row: any = locked.rows[0];
      if (!row) return { kind: 'not_found' };
      if (row.status === 'waiting_start_otp') return { kind: 'already', status: row.status };

      if (row.scheduled_at && (Date.now() - new Date(row.scheduled_at).getTime()) > GRACE_PERIOD_MS && !row.started_at) {
        await client.query(
          `UPDATE booking.bookings
              SET status = 'expired', cancelled_at = NOW(),
                  cancellation_reason = 'Booking expired: service not started within grace period',
                  version = version + 1, updated_at = NOW()
            WHERE id = $1 AND status = $2`,
          [row.id, row.status]
        );
        return { kind: 'expired' };
      }

      if (!validStartStatuses.includes(row.status)) return { kind: 'bad_state', status: row.status };

      const otp = generate6DigitOtp();
      const now = new Date();
      const expiresAt = new Date(now.getTime() + OTP_EXPIRY_MINUTES * 60 * 1000);
      // Hash and expiration persist atomically with the status flip, guarded by
      // the pre-transaction status so a concurrent writer cannot be overwritten.
      const issued = await client.query(
        `UPDATE booking.bookings
            SET start_otp = $1,
                start_otp_generated_at = $2,
                start_otp_expires_at = $3,
                start_otp_attempts = 0,
                start_otp_verified = false,
                status = 'waiting_start_otp',
                version = version + 1,
                updated_at = NOW()
          WHERE id = $4 AND status = $5
          RETURNING *`,
        [hashOtp(otp), now, expiresAt, row.id, row.status]
      );
      const fresh: any = issued.rows[0];
      if (!fresh) return { kind: 'bad_state', status: row.status }; // changed under us
      return { kind: 'issued', row: fresh, otp };
    });

    if (result.kind === 'not_found') {
      res.status(404).json({ message: 'Booking not found' });
      return;
    }
    if (result.kind === 'already') {
      res.json({ message: 'Start OTP already sent to customer', status: result.status });
      return;
    }
    if (result.kind === 'expired') {
      res.status(400).json({ message: 'Booking has expired. Service cannot be started after grace period.' });
      return;
    }
    if (result.kind === 'bad_state') {
      res.status(400).json({ message: `Cannot start service from status: ${result.status}.` });
      return;
    }

    // Committed. Side effects happen only after the OTP/hash/expiry are durable.
    const committed = result.row;
    await logBookingActivity(committed.id, 'START_OTP_GENERATED', 'provider', req.user?._id, { expiresAt: committed.start_otp_expires_at, attempts: 0 });

    emitSocketEvent(committed.user_id, 'otp_generated', {
      type: 'start',
      otp: result.otp,
      bookingId: committed.id,
      bookingRef: committed.booking_id,
    }).catch(console.error);

    sendOtpToCustomer(committed, result.otp, 'start').then(() => {
      logBookingActivity(committed.id, 'START_OTP_SENT', 'system', undefined, { type: 'start' }).catch(console.error);
    }).catch(console.error);

    res.json({ message: 'Start OTP sent to customer successfully', status: 'waiting_start_otp' });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Verify Start OTP
// @route   POST /api/bookings/:id/verify-start-otp
// @access  Private (Provider)
//
// Atomic start gate. Everything that decides the transition — status, attempt
// budget, expiry, the OTP itself and the face evidence — is read from the
// booking row under `FOR UPDATE`, and the transition writes back with a status
// guard in the same transaction. Two racing correct-OTP requests therefore
// cannot both transition: the loser re-reads the row the winner just flipped
// off 'waiting_start_otp'. Success/failure audits commit with the write, so a
// crash cannot leave a started service without evidence (or vice versa).
type StartOutcome =
  | { kind: 'not_found' }
  | { kind: 'no_otp' }
  | { kind: 'already_started'; row: any }
  | { kind: 'bad_state'; status: string }
  | { kind: 'max_attempts'; attempts: number }
  | { kind: 'expired' }
  | { kind: 'bad_otp'; attempts: number }
  | { kind: 'face_rejected'; code: string; message: string }
  | { kind: 'conflict' }
  | { kind: 'started'; row: any; evidenceId: string | null };

export const verifyStartOtp = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { otp } = req.body;
    if (!otp) {
      res.status(400).json({ message: 'Please provide the OTP' });
      return;
    }

    // Pre-read resolves the caller's provider binding only. It is NOT trusted
    // for any decision below: the locked row is the authority.
    const preRead = await BookingRepository.findById(req.params.id);
    if (!preRead) {
      res.status(404).json({ message: 'Booking not found' });
      return;
    }

    const auth = await checkProviderAuth(req, preRead, res);
    if (!auth.ok) return;
    const actorId = req.user?._id ? String(req.user._id) : undefined;

    const db = getDb();
    const outcome: StartOutcome = await withTransaction(db, async (client) => {
      const locked = await client.query(
        `SELECT * FROM booking.bookings
          WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1 OR booking_id = $1)
            AND deleted_at IS NULL
            AND provider_id::text = $2
          FOR UPDATE`,
        [String(req.params.id), auth.providerId]
      );
      const row: any = locked.rows[0];
      if (!row) return { kind: 'not_found' };

      // Idempotent replay: the service has already been started (or is past
      // that point). Report the current truth, write nothing.
      if (ALREADY_STARTED_STATUSES.includes(row.status)) {
        return { kind: 'already_started', row };
      }

      // Expected state for a start verification.
      if (row.status !== START_OTP_EXPECTED_STATUS) {
        return { kind: 'bad_state', status: row.status };
      }

      const attempts = Number(row.start_otp_attempts) || 0;
      if (attempts >= OTP_MAX_ATTEMPTS) {
        await insertActivityInTx(client, row.id, 'OTP_MAX_ATTEMPTS_REACHED', 'provider', actorId, { type: 'start', attempts });
        return { kind: 'max_attempts', attempts };
      }

      if (!row.start_otp) {
        // Status says waiting but no OTP was ever issued: do not fall through
        // to a hash compare against NULL.
        return { kind: 'no_otp' };
      }

      const expiresAt = row.start_otp_expires_at ? new Date(row.start_otp_expires_at).getTime() : null;
      const generatedAt = row.start_otp_generated_at ? new Date(row.start_otp_generated_at).getTime() : null;
      const deadline = expiresAt ?? (generatedAt != null ? generatedAt + OTP_EXPIRY_MINUTES * 60 * 1000 : null);
      if (deadline == null || Date.now() > deadline) {
        await insertActivityInTx(client, row.id, 'START_OTP_EXPIRED', 'system', undefined, {
          expiresAt: deadline != null ? new Date(deadline).toISOString() : null,
        });
        return { kind: 'expired' };
      }

      // Constant-time hash comparison prevents timing attacks.
      const isOtpValid = safeCompareHashes(row.start_otp, hashOtp(String(otp).trim()));

      if (!isOtpValid) {
        // The attempt counter is incremented under the same row lock, so two
        // concurrent wrong guesses cannot both "read 0" and lose an attempt.
        const newAttempts = attempts + 1;
        await client.query(
          `UPDATE booking.bookings SET start_otp_attempts = $1, version = version + 1, updated_at = NOW() WHERE id = $2`,
          [newAttempts, row.id]
        );
        await insertActivityInTx(client, row.id, 'START_OTP_VERIFICATION_FAILED', 'provider', actorId, {
          attempts: newAttempts, maxAttempts: OTP_MAX_ATTEMPTS,
        });
        return { kind: 'bad_otp', attempts: newAttempts };
      }

      // Correct OTP. Face evidence is read under the same lock; the client
      // never gets to assert that a verification happened.
      //
      // Explicit single-use (Phase 2.1 A.5): a pass is consumed by stamping
      // bookings.face_verification_id. Rows already referenced by ANY booking's
      // face_verification_id are filtered out here, so the same capture can
      // never start a second service even if a plan were reset to
      // waiting_start_otp. The evidence table itself stays append-only.
      const faceRes = await client.query(
        `SELECT v.id, v.provider_id, v.status, v.method, v.liveness_passed, v.override_reason, v.created_at
           FROM booking.booking_face_verifications v
          WHERE v.booking_id = $1
            AND NOT EXISTS (
              SELECT 1 FROM booking.bookings consumed
               WHERE consumed.face_verification_id = v.id
            )
          ORDER BY v.created_at DESC
          LIMIT 5`,
        [row.id]
      );
      const face = evaluateFaceEvidence((faceRes.rows || []) as FaceEvidenceRow[], {
        assignedProviderId: row.provider_id ? String(row.provider_id) : null,
      });
      if (!face.ok) {
        await insertActivityInTx(client, row.id, 'START_FACE_VERIFICATION_REJECTED', 'provider', actorId, { code: face.code });
        return { kind: 'face_rejected', code: face.code, message: face.message };
      }

      const now = new Date();
      const updated = await client.query(
        `UPDATE booking.bookings
            SET start_otp_verified = true,
                start_otp_verified_at = $1,
                start_verified_at = $1,
                start_face_passed_at = $2,
                face_verification_id = $3::uuid,
                service_started_at = $1,
                started_at = $1,
                status = 'in_progress',
                version = version + 1,
                updated_at = NOW()
          WHERE id = $4
            AND status = $5
            AND COALESCE(start_otp_verified, false) = false
          RETURNING *`,
        [now, face.at, face.evidenceId, row.id, START_OTP_EXPECTED_STATUS]
      );
      const fresh: any = updated.rows[0];
      if (!fresh) return { kind: 'conflict' };

      await insertActivityInTx(client, row.id, 'START_OTP_VERIFICATION_SUCCESS', 'provider', actorId, {
        verifiedAt: now,
        faceVerificationId: face.evidenceId,
        faceMethod: face.method,
        faceGateEnforced: face.enforced,
        manualOverride: face.manualOverride,
      });
      return { kind: 'started', row: fresh, evidenceId: face.evidenceId };
    });

    switch (outcome.kind) {
      case 'not_found':
        res.status(404).json({ message: 'Booking not found' });
        return;
      case 'already_started':
        res.json({ message: 'Service already started', booking: mapBookingRow(outcome.row) });
        return;
      case 'bad_state':
        res.status(400).json({ message: 'Booking is not in a state waiting for start OTP verification', status: outcome.status });
        return;
      case 'no_otp':
        res.status(400).json({ message: 'No Start OTP has been generated for this booking. Please start the service first.' });
        return;
      case 'max_attempts':
        res.status(400).json({ message: `Maximum OTP verification attempts (${OTP_MAX_ATTEMPTS}) exceeded. Please request a new OTP.` });
        return;
      case 'expired':
        res.status(400).json({ message: 'OTP has expired. Please request a new OTP.' });
        return;
      case 'bad_otp':
        res.status(400).json({ message: `Incorrect OTP. ${OTP_MAX_ATTEMPTS - outcome.attempts} attempts remaining.` });
        return;
      case 'face_rejected':
        res.status(403).json({ message: outcome.message, code: outcome.code });
        return;
      case 'conflict':
        res.status(409).json({ message: 'Booking changed concurrently. Please retry.', code: 'START_VERIFICATION_CONFLICT' });
        return;
      case 'started':
        break;
    }

    const updated = mapBookingRow(outcome.row);

    // Side effects happen only after the transition has committed.
    sendNotification(
      updated.user_id,
      'Service Started',
      `Your service for booking ${updated.booking_id} has started.`,
      'booking_alert',
      { booking_id: updated.id }
    ).catch(err => console.error('[NOTIFICATION] Failed to send Service Started notification:', err));

    res.json({ message: 'Service started successfully', booking: updated });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Finish service - Generate End OTP
// @route   POST /api/bookings/:id/finish-service
// @access  Private (Provider)
export const finishService = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { afterPhotos } = req.body;
    if (!afterPhotos || !Array.isArray(afterPhotos) || afterPhotos.length === 0) {
      res.status(400).json({ message: 'After photos are required to complete the service' });
      return;
    }

    const booking = await BookingRepository.findById(req.params.id);
    if (!booking) {
      res.status(404).json({ message: 'Booking not found' });
      return;
    }

    const auth = await checkProviderAuth(req, booking, res);
    if (!auth.ok) return;

    if (!['in_progress', 'waiting_end_otp'].includes(booking.status)) {
      res.status(400).json({ message: `Cannot finish service from status: ${booking.status}. Booking must be 'in_progress' or 'waiting_end_otp'.` });
      return;
    }

    const db = getDb();
    const expectedFrom = ['in_progress', 'waiting_end_otp'];

    // Serialize end-OTP issuance (A.4, sibling of startService): lock the row,
    // re-check the status under the lock and mint the OTP with a guarded write
    // so concurrent finish calls cannot clobber each other's hash/expiration.
    type FinishIssue =
      | { kind: 'not_found' }
      | { kind: 'bad_state'; status: string }
      | { kind: 'issued'; row: any; otp: string };

    const result: FinishIssue = await withTransaction(db, async (client) => {
      const locked = await client.query(
        `SELECT * FROM booking.bookings
          WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1 OR booking_id = $1)
            AND deleted_at IS NULL
            AND provider_id::text = $2
          FOR UPDATE`,
        [String(req.params.id), auth.providerId]
      );
      const row: any = locked.rows[0];
      if (!row) return { kind: 'not_found' };
      if (!expectedFrom.includes(row.status)) return { kind: 'bad_state', status: row.status };

      const otp = generate6DigitOtp();
      const now = new Date();
      const expiresAt = new Date(now.getTime() + OTP_EXPIRY_MINUTES * 60 * 1000);
      const issued = await client.query(
        `UPDATE booking.bookings
            SET end_otp = $1,
                end_otp_generated_at = $2,
                end_otp_expires_at = $3,
                end_otp_attempts = 0,
                end_otp_verified = false,
                after_photos = $4,
                status = 'waiting_end_otp',
                version = version + 1,
                updated_at = NOW()
          WHERE id = $5 AND status = ANY($6::text[])
          RETURNING *`,
        [hashOtp(otp), now, expiresAt, afterPhotos, row.id, expectedFrom]
      );
      const fresh: any = issued.rows[0];
      if (!fresh) return { kind: 'bad_state', status: row.status }; // changed under us
      return { kind: 'issued', row: fresh, otp };
    });

    if (result.kind === 'not_found') {
      res.status(404).json({ message: 'Booking not found' });
      return;
    }
    if (result.kind === 'bad_state') {
      res.status(400).json({ message: `Cannot finish service from status: ${result.status}. Booking must be 'in_progress' or 'waiting_end_otp'.` });
      return;
    }

    const committed = result.row;
    await logBookingActivity(committed.id, 'END_OTP_GENERATED', 'provider', req.user?._id, { expiresAt: committed.end_otp_expires_at, attempts: 0 });

    emitSocketEvent(committed.user_id, 'otp_generated', {
      type: 'end',
      otp: result.otp,
      bookingId: committed.id,
      bookingRef: committed.booking_id,
    }).catch(console.error);

    sendOtpToCustomer(committed, result.otp, 'end').then(() => {
      logBookingActivity(committed.id, 'END_OTP_SENT', 'system', undefined, { type: 'end' }).catch(console.error);
    }).catch(console.error);

    res.json({ message: 'End OTP sent to customer successfully', status: 'waiting_end_otp' });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Verify End OTP and complete booking
// @route   POST /api/bookings/:id/verify-end-otp
// @access  Private (Provider)
//
// Atomic completion gate (Phase 2.1). Mirrors verifyStartOtp: every decision
// input — status, attempt budget, expiry and the OTP hash — is read from the
// booking row under SELECT ... FOR UPDATE, and the completion writes back with
// a status + already-verified guard in the SAME transaction. Two racing
// correct end-OTPs therefore cannot both complete the booking, recollect the
// payment projection or enqueue a settlement twice: the loser re-reads the row
// the winner just flipped off the waiting set and matches 0 rows.
//
// The commission lookup is an internal HTTP read and is intentionally done
// OUTSIDE the row lock (so a slow provider-service cannot hold the booking
// locked); only the money FIELDS derived from the locked row are written.
type EndOutcome =
  | { kind: 'not_found' }
  | { kind: 'already_completed'; row: any }
  | { kind: 'bad_state'; status: string }
  | { kind: 'max_attempts'; attempts: number }
  | { kind: 'expired' }
  | { kind: 'no_otp' }
  | { kind: 'bad_otp'; attempts: number }
  | { kind: 'conflict' }
  | {
      kind: 'completed'; row: any; isPrepaid: boolean; payableAmount: number;
      commissionPercentage: number; commissionAmount: number; providerPayout: number;
    };

const END_EXPECTED_STATUSES = ['in_progress', 'waiting_end_otp'];

/**
 * Membership-based commission for a provider (defaults to 15%). Read-only and
 * performed before the row is locked so no network call happens under FOR UPDATE.
 */
const resolveCommissionPercentage = async (providerId: any): Promise<number> => {
  let commissionPercentage = 15;
  if (!providerId) return commissionPercentage;
  const providers = await getProvidersBatch([providerId]);
  const provider = providers.length > 0 ? providers[0] : null;
  if (provider?.user_id) {
    const membership = await getActiveMembershipFeatures(provider.user_id.toString());
    if (membership && membership.role === 'provider' && membership.providerConfig?.commissionPercentage !== undefined) {
      commissionPercentage = membership.providerConfig.commissionPercentage;
    }
  }
  return commissionPercentage;
};

export const verifyEndOtp = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { otp } = req.body;
    if (!otp) {
      res.status(400).json({ message: 'Please provide the OTP' });
      return;
    }

    // Pre-read resolves the caller's provider binding and lets us skip the
    // commission HTTP when the OTP clearly does not match. It is NOT trusted
    // for any decision below: the locked row is the authority.
    const preRead = await BookingRepository.findById(req.params.id);
    if (!preRead) {
      res.status(404).json({ message: 'Booking not found' });
      return;
    }

    const auth = await checkProviderAuth(req, preRead, res);
    if (!auth.ok) return;
    const actorId = req.user?._id ? String(req.user._id) : undefined;

    // Commission is only worth fetching when the OTP looks correct.
    let commissionPercentage = 15;
    const preOtpLooksValid =
      preRead.status === 'in_progress' || preRead.status === 'waiting_end_otp'
        ? safeCompareHashes(preRead.end_otp, hashOtp(String(otp).trim()))
        : false;
    if (preOtpLooksValid) {
      commissionPercentage = await resolveCommissionPercentage(preRead.provider_id);
    }

    const db = getDb();
    const outcome: EndOutcome = await withTransaction(db, async (client) => {
      const locked = await client.query(
        `SELECT * FROM booking.bookings
          WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1 OR booking_id = $1)
            AND deleted_at IS NULL
            AND provider_id::text = $2
          FOR UPDATE`,
        [String(req.params.id), auth.providerId]
      );
      const row: any = locked.rows[0];
      if (!row) return { kind: 'not_found' };

      // Idempotent replay: already completed. Report current truth, write nothing.
      if (['completed', 'service_completed'].includes(row.status)) {
        return { kind: 'already_completed', row };
      }
      if (!END_EXPECTED_STATUSES.includes(row.status)) {
        return { kind: 'bad_state', status: row.status };
      }

      const attempts = Number(row.end_otp_attempts) || 0;
      if (attempts >= OTP_MAX_ATTEMPTS) {
        await insertActivityInTx(client, row.id, 'OTP_MAX_ATTEMPTS_REACHED', 'provider', actorId, { type: 'end', attempts });
        return { kind: 'max_attempts', attempts };
      }
      if (!row.end_otp) {
        return { kind: 'no_otp' };
      }

      const expiresAt = row.end_otp_expires_at ? new Date(row.end_otp_expires_at).getTime() : null;
      const generatedAt = row.end_otp_generated_at ? new Date(row.end_otp_generated_at).getTime() : null;
      const deadline = expiresAt ?? (generatedAt != null ? generatedAt + OTP_EXPIRY_MINUTES * 60 * 1000 : null);
      if (deadline == null || Date.now() > deadline) {
        await insertActivityInTx(client, row.id, 'END_OTP_EXPIRED', 'system', undefined, {
          expiresAt: deadline != null ? new Date(deadline).toISOString() : null,
        });
        return { kind: 'expired' };
      }

      const isOtpValid = safeCompareHashes(row.end_otp, hashOtp(String(otp).trim()));
      if (!isOtpValid) {
        const newAttempts = attempts + 1;
        await client.query(
          `UPDATE booking.bookings SET end_otp_attempts = $1, version = version + 1, updated_at = NOW() WHERE id = $2`,
          [newAttempts, row.id]
        );
        await insertActivityInTx(client, row.id, 'END_OTP_VERIFICATION_FAILED', 'provider', actorId, {
          attempts: newAttempts, maxAttempts: OTP_MAX_ATTEMPTS,
        });
        return { kind: 'bad_otp', attempts: newAttempts };
      }

      // Correct end OTP. Money fields derived from the LOCKED row.
      const payableAmount = row.payable_amount || row.final_amount || 0;
      const commissionAmount = (payableAmount * commissionPercentage) / 100;
      const providerPayout = payableAmount - commissionAmount;
      const isPrepaid = row.payment_status === 'paid' || row.payment_status === 'completed';
      const nextStatus = isPrepaid ? 'completed' : 'service_completed';
      const nextFinanceStatus = isPrepaid ? 'payment_verified' : 'collecting';
      const now = new Date();

      const updated = await client.query(
        `UPDATE booking.bookings
            SET end_otp_verified = true,
                end_otp_verified_at = $1,
                service_ended_at = $1,
                completed_at = CASE WHEN $2 = 'completed' THEN $1 ELSE completed_at END,
                status = $2,
                finance_status = $3,
                commission_percentage = $4,
                commission_amount = $5,
                provider_payout = $6,
                invoice_url = $7,
                version = version + 1,
                updated_at = NOW()
          WHERE id = $8
            AND status = ANY($9::text[])
            AND COALESCE(end_otp_verified, false) = false
          RETURNING *`,
        [
          now, nextStatus, nextFinanceStatus, commissionPercentage, commissionAmount, providerPayout,
          `/invoices/${row.booking_id}.pdf`, row.id, END_EXPECTED_STATUSES,
        ]
      );
      const fresh: any = updated.rows[0];
      if (!fresh) return { kind: 'conflict' };

      // Payment-collection projection and the settlement outbox are written in
      // the SAME transaction as the completion, so money state and lifecycle
      // commit or roll back together. The outbox is idempotent on event_id.
      await client.query(
        `INSERT INTO booking.booking_payment_collections (
           booking_id, status, method, final_amount, collected_amount, remaining_amount,
           confirmed_by, confirmed_at, financial_snapshot
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (booking_id) DO UPDATE
           SET status = EXCLUDED.status,
               method = EXCLUDED.method,
               final_amount = EXCLUDED.final_amount,
               collected_amount = EXCLUDED.collected_amount,
               remaining_amount = EXCLUDED.remaining_amount,
               confirmed_by = EXCLUDED.confirmed_by,
               confirmed_at = EXCLUDED.confirmed_at,
               financial_snapshot = EXCLUDED.financial_snapshot,
               updated_at = NOW()`,
        [
          row.id,
          isPrepaid ? 'verified' : 'pending',
          isPrepaid ? 'prepaid' : 'cash',
          payableAmount,
          isPrepaid ? payableAmount : 0,
          isPrepaid ? 0 : payableAmount,
          isPrepaid ? 'system' : null,
          isPrepaid ? now : null,
          JSON.stringify({
            subtotal: row.base_price,
            final_amount: payableAmount,
            platform_commission: commissionAmount,
            provider_earning: providerPayout,
          }),
        ]
      );

      if (isPrepaid && row.provider_id) {
        // Amendment deltas already collected online sit in the platform's
        // account (payable_amount includes them), so they are netted out to
        // avoid a double payout.
        const collectedOnline = await BookingAmendmentRepository.sumCollectedOnlineDeltas(String(row.id)).catch(() => 0);
        const settlementAmount = Math.max(0, payableAmount - collectedOnline);
        await client.query(
          `INSERT INTO booking.settlement_outbox (event_id, booking_id, provider_id, amount, status)
           VALUES ($1, $2, $3::uuid, $4, 'PENDING')
           ON CONFLICT (event_id) DO NOTHING`,
          [`settle_${row.id}`, row.id, row.provider_id, settlementAmount]
        );
      }

      await insertActivityInTx(client, row.id, 'END_OTP_VERIFICATION_SUCCESS', 'provider', actorId, {
        verifiedAt: now, status: nextStatus, isPrepaid, payableAmount,
      });

      return { kind: 'completed', row: fresh, isPrepaid, payableAmount, commissionPercentage, commissionAmount, providerPayout };
    });

    // Non-completion outcomes: no post-commit side effects at all.
    switch (outcome.kind) {
      case 'not_found':
        res.status(404).json({ message: 'Booking not found' });
        return;
      case 'already_completed':
        res.json({ message: 'Booking already completed', booking: mapBookingRow(outcome.row) });
        return;
      case 'bad_state':
        res.status(400).json({ message: 'Booking is not in a state waiting for end OTP verification' });
        return;
      case 'no_otp':
        res.status(400).json({ message: 'No End OTP has been generated for this booking. Please finish the service first.' });
        return;
      case 'max_attempts':
        res.status(400).json({ message: `Maximum OTP verification attempts (${OTP_MAX_ATTEMPTS}) exceeded. Please request a new OTP.` });
        return;
      case 'expired':
        res.status(400).json({ message: 'OTP has expired. Please request a new OTP.' });
        return;
      case 'bad_otp':
        res.status(400).json({ message: `Incorrect OTP. ${OTP_MAX_ATTEMPTS - outcome.attempts} attempts remaining.` });
        return;
      case 'conflict':
        res.status(409).json({ message: 'Booking changed concurrently. Please retry.', code: 'END_VERIFICATION_CONFLICT' });
        return;
      case 'completed':
        break;
    }

    const updated = mapBookingRow(outcome.row);

    // Post-commit, best-effort side effects — only after a committed completion.
    await PaymentCollectionAuditRepository.log({
      bookingId: outcome.row.id,
      action: 'otp_verified',
      actor: 'provider',
      amount: outcome.payableAmount,
      details: {
        commissionPercentage: outcome.commissionPercentage,
        commissionAmount: outcome.commissionAmount,
        providerPayout: outcome.providerPayout,
        isPrepaid: outcome.isPrepaid,
      },
    }).catch(() => {});

    if (outcome.isPrepaid) {
      await CouponRedemptionRepository.deleteByBookingId(outcome.row.id).catch(() => {});

      if (outcome.row.provider_id) {
        const PROV_URL = process.env.PROVIDER_SERVICE_URL || 'http://127.0.0.1:5003';
        axios.post(`${PROV_URL}/api/providers/internal/release`, {
          provider_id: outcome.row.provider_id,
        }, {
          headers: { 'x-internal-service-key': process.env.INTERNAL_SERVICE_KEY || '' },
        }).catch(e => console.error('[BOOKING] Failed to release provider:', e.message));
      }

      sendNotification(
        updated.user_id,
        'Booking Completed!',
        `Your booking ${updated.booking_id} has been marked as completed successfully. Thank you for choosing BharatClap!`,
        'booking_alert',
        { booking_id: updated.id }
      ).catch(console.error);

      res.json({ message: 'Booking completed successfully', booking: updated });
    } else {
      sendNotification(
        updated.user_id,
        'Service Completed — Payment Due',
        `Your service for booking ${updated.booking_id} is complete. Please pay ₹${outcome.payableAmount} to the provider.`,
        'payment_alert',
        { booking_id: updated.id }
      ).catch(console.error);

      res.json({
        message: 'Service completed. Payment collection pending.',
        booking: updated,
        payment_collection: { status: 'pending', final_amount: outcome.payableAmount },
      });
    }
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

/**
 * @desc    Legacy one-shot "verify booking" endpoint — RETIRED (audit C8 / decision D3).
 * @route   POST /api/bookings/:id/verify
 * @access  —
 *
 * The old handler checked only the START otp, performed NO provider
 * authorization, ignored the booking state machine, hard-coded a 15%
 * commission and jumped the booking straight to 'completed' while enqueueing a
 * settlement. That is a live bypass of the OTP gate and of the start-of-service
 * face gate, so it is closed rather than patched: every check it skipped would
 * have to be re-implemented here, which is exactly what verifyStartOtp /
 * verifyEndOtp already do atomically.
 *
 * No caller reaches it — the web app and both Flutter builds use
 * /verify-start-otp and /verify-end-otp (verified by grep across frontend,
 * serviceapp and customerapp). The route stays mounted and answers 410 Gone so
 * any stale client gets an actionable error instead of a 404, and the attempt
 * is audited. Legacy COD jobs are unaffected: they complete through
 * verifyEndOtp plus the COD collection-link webhook, never through this path.
 */
export const verifyBookingOtp = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const booking = await BookingRepository.findById(req.params.id).catch(() => null);
    if (booking) {
      await logBookingActivity(booking.id, 'LEGACY_VERIFY_RETIRED', 'provider', req.user?._id, {
        path: req.originalUrl,
        method: req.method,
      });
    }
    res.status(410).json({
      message: 'This endpoint has been retired. Start the service with POST /api/bookings/:id/verify-start-otp and complete it with POST /api/bookings/:id/verify-end-otp.',
      code: 'LEGACY_VERIFY_RETIRED',
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Resend OTP
// @route   POST /api/bookings/:id/resend-otp
// @access  Private (Provider)
export const resendOtp = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { type } = req.body;
    if (type !== 'start' && type !== 'end') {
      res.status(400).json({ message: "Invalid type. Must be 'start' or 'end'." });
      return;
    }

    const booking = await BookingRepository.findById(req.params.id);
    if (!booking) {
      res.status(404).json({ message: 'Booking not found' });
      return;
    }

    const auth = await checkProviderAuth(req, booking, res);
    if (!auth.ok) return;

    const db = getDb();
    const startAllowed = ['waiting_start_otp'];
    const endAllowed = ['in_progress', 'waiting_end_otp', 'service_completed'];

    // Serialize OTP replacement (A.4): the row is locked FOR UPDATE and the
    // new hash/expiration are written with a status guard in the same
    // transaction, so two concurrent resends cannot both replace the OTP (or
    // strand one caller's hash). Outcomes are RETURNED, never thrown.
    type ResendOutcome =
      | { kind: 'not_found' }
      | { kind: 'bad_state' }
      | { kind: 'sent'; row: any; otp: string };

    const result: ResendOutcome = await withTransaction(db, async (client) => {
      const locked = await client.query(
        `SELECT * FROM booking.bookings
          WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1 OR booking_id = $1)
            AND deleted_at IS NULL
            AND provider_id::text = $2
          FOR UPDATE`,
        [String(req.params.id), auth.providerId]
      );
      const row: any = locked.rows[0];
      if (!row) return { kind: 'not_found' };

      const newOtp = generate6DigitOtp();
      const now = new Date();
      const expiresAt = new Date(now.getTime() + OTP_EXPIRY_MINUTES * 60 * 1000);
      const otpHash = hashOtp(newOtp);

      if (type === 'start') {
        if (!startAllowed.includes(row.status)) return { kind: 'bad_state' };
        const updated = await client.query(
          `UPDATE booking.bookings
              SET start_otp = $1, start_otp_generated_at = $2, start_otp_expires_at = $3, start_otp_attempts = 0,
                  version = version + 1, updated_at = NOW()
            WHERE id = $4 AND status = $5
            RETURNING *`,
          [otpHash, now, expiresAt, row.id, row.status]
        );
        if (!updated.rows[0]) return { kind: 'bad_state' };
        return { kind: 'sent', row: updated.rows[0], otp: newOtp };
      }

      if (!endAllowed.includes(row.status)) return { kind: 'bad_state' };
      const updated = await client.query(
        `UPDATE booking.bookings
            SET end_otp = $1, end_otp_generated_at = $2, end_otp_expires_at = $3, end_otp_attempts = 0, status = 'waiting_end_otp',
                version = version + 1, updated_at = NOW()
          WHERE id = $4 AND status = $5
          RETURNING *`,
        [otpHash, now, expiresAt, row.id, row.status]
      );
      if (!updated.rows[0]) return { kind: 'bad_state' };
      return { kind: 'sent', row: updated.rows[0], otp: newOtp };
    });

    if (result.kind === 'not_found') {
      res.status(404).json({ message: 'Booking not found' });
      return;
    }
    if (result.kind === 'bad_state') {
      res.status(400).json({ message: type === 'start' ? 'Booking status is not waiting for start OTP' : 'Booking status is not waiting for end OTP' });
      return;
    }

    const committed = result.row;
    const committedExpiry = type === 'start' ? committed.start_otp_expires_at : committed.end_otp_expires_at;
    await logBookingActivity(committed.id, type === 'start' ? 'START_OTP_RESENT' : 'END_OTP_RESENT', 'provider', req.user?._id, { expiresAt: committedExpiry });

    emitSocketEvent(committed.user_id, 'otp_generated', {
      type,
      otp: result.otp,
      bookingId: committed.id,
      bookingRef: committed.booking_id,
    }).catch(console.error);

    sendOtpToCustomer(committed, result.otp, type).catch(console.error);

    res.json({ message: 'OTP resent successfully' });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

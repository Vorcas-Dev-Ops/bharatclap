import { Request, Response, NextFunction } from 'express';
import { BookingRepository, mapBookingRow } from '../repositories/bookingRepository';
import {
  sendSuccess, ErrorCodes, NotFoundError, BusinessError, ValidationError, ForbiddenError, ConflictError,
  logger, withTransaction,
} from '@bharatclap/shared';
import { getDb } from '../config/db';
import { lockProviderAdvisory } from '../utils/providerLock';
import { BookingAmendmentRepository } from '../repositories/bookingAmendmentRepository';
import { triggerRefundEvaluationInternal } from '../utils/internalApi';
import { hasAdminPermission } from '../middleware/authMiddleware';

type OverrideKind = 'force_start' | 'override_start_otp' | 'override_end_otp';

const overrideTargetStatus = (kind: OverrideKind): string =>
  kind === 'override_end_otp' ? 'completed' : 'in_progress';

const overrideAllowedFrom = (kind: OverrideKind): string[] => {
  // Each override only ever acts from the states its legacy counterpart acted
  // from, then guards the write with that same status under the row lock.
  if (kind === 'override_end_otp') return ['waiting_end_otp'];
  if (kind === 'override_start_otp') return ['arrived', 'waiting_start_otp'];
  // force_start: an admin may begin a dispatched job early, from any pre-start
  // state, but never once it is already running (that is handled idempotently).
  return ['assigned', 'accepted', 'confirmed', 'ready_confirmed', 'on_the_way', 'arrived', 'reached', 'waiting_start_otp'];
};

const overrideActivityAction = (kind: OverrideKind): string =>
  kind === 'override_end_otp'
    ? 'ADMIN_OVERRIDE_END'
    : kind === 'override_start_otp'
      ? 'ADMIN_OVERRIDE_START'
      : 'ADMIN_FORCE_START';

/**
 * The guarded state transition for an administrative override. It writes ONLY
 * operational facts (status + timestamps + settlement), never the customer-
 * side verification flags. The `COALESCE(*_otp_verified, false) = false` and
 * `status = $3` conditions make it a compare-and-set: if the row moved under
 * us (a real OTP verification, or a concurrent override) it matches 0 rows and
 * the whole transaction aborts, so the override record can never commit
 * against a state we did not actually transition.
 */
const overrideTransitionSql = (kind: OverrideKind): string =>
  kind === 'override_end_otp'
    ? `UPDATE booking.bookings
          SET status = 'completed',
              completed_at = $1,
              service_ended_at = $1,
              settlement_status = 'Created',
              version = version + 1,
              updated_at = NOW()
        WHERE id = $2 AND status = $3 AND COALESCE(end_otp_verified, false) = false
        RETURNING status`
    : `UPDATE booking.bookings
          SET status = 'in_progress',
              started_at = $1,
              service_started_at = $1,
              version = version + 1,
              updated_at = NOW()
        WHERE id = $2 AND status = $3 AND COALESCE(start_otp_verified, false) = false
        RETURNING status`;

type OverrideOutcome =
  | { kind: 'not_found' }
  | { kind: 'bad_state'; current: string }
  | { kind: 'conflict' }
  | { kind: 'done'; previous: string };

/**
 * Apply an administrative verification override: authorize, require a reason,
 * then — in ONE locked transaction — write the append-only override record,
 * perform the guarded state transition and mirror it into the activity feed.
 *
 * Business failures are RETURNED as outcomes, never thrown inside the
 * transaction, because withTransaction retries on throw (withPgRetry) and a
 * deterministic rejection must not be replayed.
 */
const runVerificationOverride = async (
  db: any,
  bookingId: string,
  kind: OverrideKind,
  req: Request,
  adminId: string,
  rawReason: unknown
): Promise<{ applied: boolean; reason: string }> => {
  // 1. Explicit authorization. Only bookings:face_override may bypass the
  //    start-of-service OTP/face gate or override a pending verification.
  if (!hasAdminPermission((req as any).user, 'bookings', 'face_override')) {
    throw new ForbiddenError(
      `Administrative override '${kind}' requires the bookings:face_override permission`
    );
  }

  // 2. A reason is mandatory — an anonymous bypass is refused before any write.
  const reason = typeof rawReason === 'string' ? rawReason.trim() : '';
  if (!reason) {
    throw new ValidationError(`A 'reason' is required for the '${kind}' administrative override`);
  }

  const adminRole = ((req as any).user)?.admin_role || null;
  const allowedFrom = overrideAllowedFrom(kind);

  const outcome: OverrideOutcome = await withTransaction(db, async (client) => {
    const locked = await client.query(
      `SELECT status FROM booking.bookings
        WHERE id = $1 AND deleted_at IS NULL
        FOR UPDATE`,
      [bookingId]
    );
    const current: string | undefined = locked.rows?.[0]?.status;
    if (!current) return { kind: 'not_found' };
    if (!allowedFrom.includes(current)) return { kind: 'bad_state', current };

    const now = new Date();

    // Append-only override record (tamper-evident: immutability trigger).
    await client.query(
      `INSERT INTO booking.booking_admin_overrides
         (booking_id, action, admin_user_id, admin_role, reason, previous_status, resulting_status, detail, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        bookingId, kind, String(adminId), adminRole, reason, current, overrideTargetStatus(kind),
        JSON.stringify({ via: 'admin_action_controller', permission: 'bookings:face_override' }), now,
      ]
    );

    // Guarded state transition (operational facts only, never *_otp_verified).
    const updated = await client.query(overrideTransitionSql(kind), [now, bookingId, current]);
    if (!updated.rows?.[0]) return { kind: 'conflict' };

    // Mirror into the activity feed, in the same transaction.
    await client.query(
      `INSERT INTO booking.booking_activities (booking_id, action, actor, details)
       VALUES ($1, $2, 'admin', $3)`,
      [
        bookingId, overrideActivityAction(kind),
        JSON.stringify({ admin_user_id: String(adminId), admin_role: adminRole, reason, from: current, to: overrideTargetStatus(kind) }),
      ]
    );

    return { kind: 'done', previous: current };
  });

  switch (outcome.kind) {
    case 'not_found':
      throw new NotFoundError('Booking record not found');
    case 'bad_state':
      // Nothing to override from this state (e.g. already started/completed).
      return { applied: false, reason: outcome.current };
    case 'conflict':
      throw new ConflictError(`Booking changed concurrently while applying '${kind}'. Please retry.`);
    case 'done':
      return { applied: true, reason };
  }
};

export const handleBookingAdminAction = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const id = req.params.id as string;
    const { action, providerId, reason, note } = req.body;
    const adminId = (req as any).user?._id || (req as any).user?.id || 'admin';

    const booking = await BookingRepository.findById(id);
    if (!booking) {
      throw new NotFoundError('Booking record not found');
    }

    const previousStatus = booking.status;
    const db = getDb();
    const now = new Date();

    switch (action) {
      case 'MANUAL_ASSIGN':
      case 'REASSIGN_PROVIDER': {
        if (!providerId) {
          throw new BusinessError('Provider ID is required for assignment', ErrorCodes.VALIDATION_ERROR);
        }
        // Same provider-scope advisory lock used by extend quote/approve and
        // admin assign: the write must serialise against concurrent overlap
        // checks on BOTH the outgoing and incoming provider calendars.
        // Keys are auth.users ids — what bookings.provider_id stores.
        await withTransaction(db, async (client) => {
          const targets = [String(providerId)];
          if (action === 'REASSIGN_PROVIDER' && booking.provider_id) targets.push(String(booking.provider_id));
          for (const pid of [...new Set(targets)].sort()) {
            await lockProviderAdvisory(client, pid);
          }
          await client.query(
            `UPDATE booking.bookings
             SET provider_id = (SELECT id FROM auth.users WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 LIMIT 1),
                 status = 'assigned',
                 dispatch_status = 'Provider Assigned',
                 assigned_at = $2,
                 version = version + 1,
                 updated_at = NOW()
             WHERE id = $3`,
            [String(providerId), now, booking.id]
          );
        });
        break;
      }

      case 'FORCE_START': {
        // Administrative override of the start gate (reason + bookings:
        // face_override enforced inside). Never writes *_otp_verified.
        await runVerificationOverride(db, String(booking.id), 'force_start', req, adminId, reason);
        break;
      }

      case 'FORCE_COMPLETE': {
        await db.query(
          `UPDATE booking.bookings
           SET status = 'completed',
               completed_at = $1,
               payment_status = 'paid',
               settlement_status = 'Created',
               version = version + 1,
               updated_at = NOW()
           WHERE id = $2`,
          [now, booking.id]
        );
        break;
      }

      case 'CANCEL_WITH_WAIVER': {
        await db.query(
          `UPDATE booking.bookings
           SET status = 'cancelled',
               cancelled_at = $1,
               cancelled_by = 'admin',
               cancellation_reason = $2,
               version = version + 1,
               updated_at = NOW()
           WHERE id = $3`,
          [now, reason || 'Cancelled by Admin with fee waiver', booking.id]
        );
        // Amendment deltas follow the cancellation: unpaid ones are waived,
        // captured ones (and the original payment) go through refund-service.
        await BookingAmendmentRepository.waiveOpenDeltas(String(booking.id), 'admin_cancelled').catch(() => {});
        if (['paid', 'completed'].includes(booking.payment_status)) {
          triggerRefundEvaluationInternal(String(booking.id), 'ADMIN_CANCELLATION')
            .catch(err => console.error('[ADMIN] Refund evaluation after cancellation failed:', err?.message));
        }
        break;
      }

      case 'OVERRIDE_OTP': {
        // Same legacy branch structure: end-OTP override only from
        // waiting_end_otp, start-OTP override from arrived/waiting_start_otp.
        // The transaction re-reads the authoritative status under the row lock
        // and no-ops if the booking has moved on. Critically, neither branch
        // writes start_otp_verified / end_otp_verified any more — an admin
        // cannot manufacture a customer OTP verification. The override is
        // recorded in booking.booking_admin_overrides instead.
        const kind: OverrideKind =
          booking.status === 'waiting_end_otp' ? 'override_end_otp' : 'override_start_otp';
        await runVerificationOverride(db, String(booking.id), kind, req, adminId, reason);
        break;
      }

      case 'ADD_INTERNAL_NOTE': {
        if (note) {
          await db.query(
            `INSERT INTO booking.booking_admin_notes (booking_id, note, added_by, created_at)
             VALUES ($1, $2, $3, $4)`,
            [booking.id, note, String(adminId), now]
          );
        }
        break;
      }

      default:
        throw new BusinessError(`Unsupported admin action: ${action}`, ErrorCodes.VALIDATION_ERROR);
    }

    const updatedBooking = await BookingRepository.findById(booking.id);

    logger.info(`Admin executed action '${action}' on booking ${booking.booking_id}`, {
      service: 'booking-service',
      action: 'ADMIN_BOOKING_ACTION',
      bookingId: booking.booking_id,
      metadata: { adminId, action, previousStatus, newStatus: updatedBooking?.status, reason }
    });

    sendSuccess(res, 200, `Admin action '${action}' executed successfully`, { booking: updatedBooking });
  } catch (err) {
    next(err);
  }
};

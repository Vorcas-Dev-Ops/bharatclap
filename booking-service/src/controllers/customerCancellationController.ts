import { Request, Response, NextFunction } from 'express';
import { BookingRepository } from '../repositories/bookingRepository';
import { sendSuccess, sendError, ErrorCodes, NotFoundError, BusinessError, getInternalServiceKey } from '@bharatclap/shared';
import { getDb } from '../config/db';
import { triggerRefundEvaluationInternal, sendNotification, sendProviderNotification } from '../utils/internalApi';
import { BookingAmendmentRepository } from '../repositories/bookingAmendmentRepository';
import { onBookingCancelled } from '../utils/maskingLifecycleHooks';
import { SlotHoldService } from '../services/slotHoldService';
import {
  GracePolicyRepository,
  GracePolicyUnavailableError,
  resolveCancellationFee,
} from '../repositories/gracePolicyRepository';
import axios from 'axios';

// Machine-categorised cancellation reasons (the radio sheet maps 1:1). The human
// label is kept separately as cancel_reason; the REFUND reason is ALWAYS
// CUSTOMER_CANCELLATION regardless of the label chosen here.
const CANCEL_REASON_CATEGORIES = [
  'address_incorrect',
  'incorrect_service',
  'no_longer_required',
  'professional_unliked',
  'professional_unreachable',
  'hired_elsewhere',
];

// @desc    Public cancellation & refund policy facts for the policy pages.
// @route   GET /api/bookings/cancellation-policy
// @access  Public (read-only, no personal data)
// Serves the ACTIVE versioned grace policy — the same row the cancel endpoint
// prices from — so published numbers can never drift from enforcement. When no
// effective policy exists the endpoint reports available:false instead of
// inventing numbers (mirrors the fail-closed write path).
export const getCancellationPolicy = async (_req: Request, res: Response): Promise<void> => {
  try {
    const policy = await GracePolicyRepository.getActivePolicy();
    res.json({
      available: true,
      policy_version: policy.policy_version,
      free_cancel_minutes: policy.free_cancel_minutes,
      cancel_fee: policy.cancel_fee,
      free_modify_minutes: policy.free_modify_minutes,
      modify_fee: policy.modify_fee,
      dispatch_timeout_minutes: Number(process.env.DISPATCH_TIMEOUT_MINUTES) || 30,
    });
  } catch (e) {
    if (e instanceof GracePolicyUnavailableError) {
      res.json({ available: false });
      return;
    }
    res.status(500).json({ message: 'Error fetching cancellation policy' });
  }
};

export const handleCustomerCancellation = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const id = req.params.id as string;
    const { reason, reasonCategory } = req.body;
    const userId = (req as any).user?._id || (req as any).user?.id;

    // Validate the machine-readable reason category. A SUPPLIED category must be one
    // of the fixed enum (else 422); an absent category keeps the legacy 'other'
    // fallback so existing callers never break. Never sent as the refund reason.
    const submittedCategory = String(reasonCategory || '').trim();
    if (submittedCategory && !CANCEL_REASON_CATEGORIES.includes(submittedCategory)) {
      throw new BusinessError(
        `reasonCategory must be one of ${CANCEL_REASON_CATEGORIES.join(', ')}`,
        ErrorCodes.VALIDATION_ERROR
      );
    }
    const cancelCategory = submittedCategory || 'other';

    const booking = await BookingRepository.findById(id);
    if (!booking) {
      throw new NotFoundError('Booking record not found');
    }

    if (String(booking.user_id) !== String(userId) && (req as any).user?.role !== 'admin') {
      throw new BusinessError('Not authorized to cancel this booking', ErrorCodes.UNAUTHORIZED);
    }

    const currentStatus = booking.status;
    const isPaid = booking.payment_status === 'paid' || booking.payment_status === 'completed';

    // Rule 3: After Provider Arrived -> Admin Review Required
    if (['arrived', 'waiting_start_otp', 'in_progress', 'service_completed'].includes(currentStatus)) {
      const updated = await BookingRepository.update(booking.id, {
        status: 'cancellation_requested',
        cancel_reason: reason || 'Customer requested cancellation after provider arrival',
        cancel_reason_category: cancelCategory,
      });

      sendSuccess(res, 200, 'Cancellation request submitted for Admin Operations review as provider has already arrived', {
        bookingStatus: updated?.status || 'cancellation_requested',
        requiresAdminReview: true,
        cancellationFee: 0
      });
      return;
    }

    // Rule 1: Before Provider Accepted -> Free Cancellation
    if (['pending', 'provider_searching', 'unassigned_timeout', 'no_availability'].includes(currentStatus)) {
      const updated = await BookingRepository.atomicCancel(
        booking.id,
        booking.version,
        'customer',
        reason || 'Cancelled by customer before provider acceptance',
        cancelCategory
      );

      if (!updated) {
        throw new BusinessError('Booking was modified concurrently, please refresh and retry', ErrorCodes.VERSION_CONFLICT);
      }

      // Number masking: cancel any live call session
      onBookingCancelled(updated.id);

      // Release the reserved slot with the booking
      await SlotHoldService.releaseForBooking(updated.id, 'cancelled:before_acceptance').catch(() => {});

      // Waive any unpaid amendment deltas so no collection job picks them up
      // after the cancel (paid deltas are refunded via refund evaluation).
      await BookingAmendmentRepository.waiveOpenDeltas(String(booking.id), 'booking_cancelled').catch(() => {});

      // Trigger full refund for paid bookings
      if (isPaid) {
        triggerRefundEvaluationInternal(String(booking.id), 'CUSTOMER_CANCELLATION')
          .catch(err => console.error('[CANCELLATION] Refund evaluation failed:', err?.message));
      }

      sendNotification(
        String(booking.user_id), 'Booking Cancelled',
        `Your booking ${booking.booking_id} has been cancelled.`, 'booking_alert',
        { booking_id: booking.id }
      ).catch(() => {});

      sendSuccess(res, 200, 'Booking cancelled freely before provider acceptance (100% refund)', {
        bookingStatus: updated.status,
        cancellationFee: 0,
        refundInitiated: isPaid
      });
      return;
    }

    // Rule 2: After Provider Accepted -> grace-resolved cancellation fee.
    if (['accepted', 'assigned', 'on_the_way'].includes(currentStatus)) {
      // Resolve the fee from the ACTIVE versioned grace policy, server-side, at
      // cancellation time (never a client price / client clock). Within the free
      // window -> fee 0 (full refund, byte-for-byte today's behaviour); after ->
      // the policy cancel_fee is deducted. FAIL CLOSED when no policy: never
      // silently cancel-and-full-refund without knowing the fee.
      let cancellationFee = 0;
      try {
        const policy = await GracePolicyRepository.getActivePolicy();
        cancellationFee = resolveCancellationFee(policy, { created_at: booking.created_at }, new Date()).fee;
      } catch (e) {
        if (e instanceof GracePolicyUnavailableError) {
          sendError(res, 503, 'Cancellation policy unavailable; please retry', 'GRACE_POLICY_UNAVAILABLE');
          return;
        }
        throw e;
      }

      // CAS (version + cancellable status): a second cancel returns null -> 409,
      // so no double refund evaluation and no double fee.
      const updated = await BookingRepository.atomicCancel(
        booking.id,
        booking.version,
        'customer',
        reason || 'Cancelled by customer after provider acceptance',
        cancelCategory
      );

      if (!updated) {
        throw new BusinessError('Booking was modified concurrently, please refresh and retry', ErrorCodes.VERSION_CONFLICT);
      }

      // Number masking: cancel any live call session
      onBookingCancelled(updated.id);

      await SlotHoldService.releaseForBooking(updated.id, 'cancelled:after_acceptance').catch(() => {});

      // Waive any unpaid amendment deltas (paid deltas ride the refund
      // evaluation below as independent per-delta refund rows).
      await BookingAmendmentRepository.waiveOpenDeltas(String(booking.id), 'booking_cancelled').catch(() => {});

      const db = getDb();

      // Persist the resolved cancellation fee on booking (0 inside the grace window).
      await db.query(
        `UPDATE booking.bookings SET cancellation_fee = $1, updated_at = NOW() WHERE id = $2`,
        [cancellationFee, booking.id]
      ).catch(() => {});

      // Trigger the refund (amount minus fee) for paid bookings through the single
      // internal path. A stable idempotency key + the atomicCancel CAS make a
      // repeated cancel a no-op (no second refund evaluation). Fee 0 keeps the
      // full-refund payload byte-for-byte identical.
      if (isPaid) {
        const refundKey = `${booking.id}:CUSTOMER_CANCELLATION`;
        triggerRefundEvaluationInternal(String(booking.id), 'CUSTOMER_CANCELLATION', refundKey, cancellationFee)
          .catch(err => console.error('[CANCELLATION] Refund evaluation failed:', err?.message));
      }

      // Release provider
      if (booking.provider_id) {
        const PROV_URL = process.env.PROVIDER_SERVICE_URL || 'http://127.0.0.1:5003';
        axios.post(`${PROV_URL}/api/providers/internal/release`, {
          provider_id: booking.provider_id,
          booking_id: booking.id
        }, {
          headers: { 'x-internal-service-key': getInternalServiceKey() }
        }).catch(e => console.error('[CANCELLATION] Failed to release provider:', e.message));

        // Lead refund outbox
        await db.query(
          `INSERT INTO booking.lead_refund_outbox (event_id, booking_id, provider_id, amount, reason, status)
           VALUES ($1, $2, $3::uuid, $4, $5, 'PENDING')
           ON CONFLICT (event_id) DO NOTHING`,
          [
            `refund_${booking.id}`,
            booking.id,
            booking.provider_id,
            booking.payable_amount || 0,
            reason || 'Customer cancelled after acceptance'
          ]
        ).catch(err => console.error('[CANCELLATION] Lead refund outbox error:', err.message));

        sendProviderNotification(
          String(booking.provider_id),
          'Booking Cancelled by Customer',
          `Booking ${booking.booking_id} has been cancelled. Reason: ${reason || 'Not provided'}.`,
          'booking_alert',
          { booking_id: booking.id, cancellation_reason: reason }
        ).catch(() => {});
      }

      const feeNotice = cancellationFee > 0
        ? ` A cancellation fee of \u20b9${cancellationFee} applies.`
        : ` Cancelled within the free window \u2014 no cancellation fee.`;
      sendNotification(
        String(booking.user_id), 'Booking Cancelled',
        `Your booking ${booking.booking_id} has been cancelled.${feeNotice}`,
        'booking_alert', { booking_id: booking.id }
      ).catch(() => {});
      
      sendSuccess(res, 200, cancellationFee > 0
        ? `Booking cancelled after provider acceptance (\u20b9${cancellationFee} cancellation fee applied)`
        : 'Booking cancelled within the free-grace window (no cancellation fee)', {
        bookingStatus: updated.status,
        cancellationFee,
        refundInitiated: isPaid
      });
      return;
    }

    throw new BusinessError(`Cannot cancel booking in current status: ${currentStatus}`, ErrorCodes.BOOKING_NOT_CANCELLABLE);
  } catch (err) {
    next(err);
  }
};

import { Request, Response } from 'express';
import { RefundRepository } from '../repositories/refundRepository';
import { getDb } from '../config/db';
import axios from 'axios';
import { getInternalServiceKey } from '@bharatclap/shared';

// payment-service listens on 5005 (refundEventOutboxPoller.ts and
// webhookController.ts in this service already default to it). The old 5002
// fallback pointed at catalog-service, which answers 404 for
// /api/payments/booking/:id -- and the catch below reads a 404 as "no payment
// on this booking", so captured bookings were silently reported as
// payment_not_captured and no refund row was ever created.
const PAYMENT_SERVICE_URL = process.env.PAYMENT_SERVICE_URL || 'http://127.0.0.1:5005';
const INTERNAL_KEY = getInternalServiceKey();

const VALID_REFUND_REASONS = [
  'PROVIDER_SEARCH_TIMEOUT',
  'MAX_REDISPATCH_EXCEEDED',
  'ADMIN_CANCELLATION',
  'CUSTOMER_CANCELLATION',
] as const;
type RefundReason = typeof VALID_REFUND_REASONS[number];

/**
 * Amendment delta reconciliation on cancellation (independent of the original
 * booking collection):
 *  - Collected ONLINE deltas (method upi/prepaid) carry their own Razorpay
 *    transaction, so each gets its own REQUESTED refund row; the processing
 *    poller sends them to Razorpay against the delta payment — the original
 *    capture is untouched.
 *  - Collected COD deltas were handed over in cash: recorded as a refund
 *    entry without a gateway transaction so finance reconciles manually.
 *  - Unpaid deltas (pending / link_created / failed) are waived so no future
 *    collection or payout job can pick them up.
 * Best-effort: never blocks the original-amount refund path.
 */
const reconcileAmendmentDeltas = async (bookingId: string, reason: string): Promise<any[]> => {
  const db = getDb();
  const outcomes: any[] = [];
  try {
    const deltas = await db.query(
      `SELECT p.id, p.amendment_id, p.amount, p.method, p.status, p.transaction_id,
              b.user_id AS customer_id, b.provider_id
       FROM booking.booking_amendment_payments p
       JOIN booking.bookings b ON b.id = p.booking_id
       WHERE p.booking_id = public.try_uuid($1)
         AND p.status IN ('collected', 'pending', 'link_created', 'failed')`,
      [bookingId]
    );

    for (const d of deltas.rows) {
      const amount = Number(d.amount);
      if (d.status === 'collected') {
        const idem = `${bookingId}:AMENDMENT_DELTA:${d.amendment_id}`;
        const existing = await RefundRepository.findByIdempotency(bookingId, idem);
        if (existing) {
          outcomes.push({ amendment_id: String(d.amendment_id), action: 'already_exists', refund_id: existing.id });
          continue;
        }
        if (amount > 0) {
          const isCash = d.method === 'cod' || !d.transaction_id;
          const refund = await RefundRepository.create({
            bookingId,
            customerId: String(d.customer_id),
            providerId: d.provider_id ? String(d.provider_id) : undefined,
            refundAmount: amount,
            refundType: 'partial',
            reason,
            // Cash deltas have no gateway payment to refund against: park them
            // in PENDING_GATEWAY (outside the Razorpay poller) for manual
            // settlement reconciliation.
            status: isCash ? 'PENDING_GATEWAY' : 'REQUESTED',
            idempotencyKey: idem,
            metadata: {
              amendmentPaymentId: String(d.id),
              amendmentId: String(d.amendment_id),
              method: d.method,
              // The delta was captured against its own Razorpay payment; the
              // poller refunds THIS id, never the original booking payment.
              ...(!isCash ? { razorpayPaymentId: String(d.transaction_id) } : { cashSettlement: true }),
            },
          });
          outcomes.push({ amendment_id: String(d.amendment_id), action: 'delta_refund_created', refund_id: refund.id });
        }
      } else {
        await db.query(
          `UPDATE booking.booking_amendment_payments
           SET status = 'waived', updated_at = NOW()
           WHERE id = $1 AND status IN ('pending', 'link_created', 'failed')`,
          [d.id]
        );
        outcomes.push({ amendment_id: String(d.amendment_id), action: 'delta_waived' });
      }
    }
  } catch (err: any) {
    console.error('[REFUND] Amendment delta reconciliation failed:', err?.message);
  }
  return outcomes;
};

/**
 * Internal idempotent refund evaluation.
 * Called by booking-service when a booking times out or is cancelled.
 */
export const evaluateRefund = async (req: Request, res: Response): Promise<void> => {
  try {
    const { booking_id, reason, cancellation_fee } = req.body;
    if (!booking_id || !reason) {
      res.status(400).json({ message: 'booking_id and reason are required' });
      return;
    }

    if (!VALID_REFUND_REASONS.includes(reason as RefundReason)) {
      res.status(400).json({
        message: `Invalid refund reason. Must be one of: ${VALID_REFUND_REASONS.join(', ')}`
      });
      return;
    }

    const idempotencyKey = (req.headers['x-idempotency-key'] as string)
      || `${booking_id}:${reason}`;

    // Amendment deltas are reconciled on EVERY evaluation (independent of the
    // original capture): collected deltas get their own refund rows, unpaid
    // deltas are waived. Idempotent; never throws.
    const amendmentOutcomes = await reconcileAmendmentDeltas(String(booking_id), reason);

    // Idempotency: if record already exists, return it
    const existing = await RefundRepository.findByIdempotency(booking_id, idempotencyKey);
    if (existing) {
      res.json({ action: 'already_exists', refund: existing, amendment_outcomes: amendmentOutcomes });
      return;
    }

    // Query payment-service for authoritative payment status
    let payment: any = null;
    let paymentFound = false;
    try {
      const payRes = await axios.get(
        // Internal by-booking read (x-internal-service-key). The old
        // /api/payments/booking/:id path never existed on payment-service, so
        // every call 404ed and fell into the branch below as "no payment".
        `${PAYMENT_SERVICE_URL}/api/payments/internal/by-booking/${booking_id}`,
        {
          headers: { 'x-internal-service-key': INTERNAL_KEY },
          timeout: 10_000
        }
      );
      payment = payRes.data?.data || payRes.data;
      paymentFound = true;
    } catch (err: any) {
      if (err.response?.status === 404) {
        paymentFound = false;
      } else {
        res.status(502).json({
          message: 'Payment service unavailable. Cannot evaluate refund. Will retry.',
          error: err.message
        });
        return;
      }
    }

    // Only refund if payment was actually captured/paid. payment.payments
    // .payment_status is constrained to the Razorpay vocabulary ('Created',
    // 'Authorized', 'Captured', 'Refunded', ...), so compare case-insensitively
    // -- a case-sensitive match against these lowercase literals never hit and
    // every cancellation came back as payment_not_captured.
    const capturedStatuses = ['completed', 'paid', 'captured'];
    const paymentStatus = String(payment?.payment_status || '').toLowerCase();
    if (!paymentFound || !payment || !capturedStatuses.includes(paymentStatus)) {
      res.json({ action: 'no_refund_needed', reason: 'payment_not_captured', amendment_outcomes: amendmentOutcomes });
      return;
    }

    // Support partial refunds: deduct cancellation_fee if provided
    const fullAmount = Number(payment.amount);
    const fee = Number(cancellation_fee) || 0;
    const refundAmount = Math.max(0, fullAmount - fee);
    const refundType = fee > 0 ? 'partial' : 'full';

    if (refundAmount <= 0) {
      res.json({ action: 'no_refund_needed', reason: 'cancellation_fee_covers_full_amount', amendment_outcomes: amendmentOutcomes });
      return;
    }

    const refund = await RefundRepository.create({
      bookingId: booking_id,
      customerId: payment.user_id,
      providerId: payment.provider_id,
      refundAmount,
      refundType,
      reason,
      status: 'REQUESTED',
      idempotencyKey,
      metadata: {
        paymentId: payment._id?.toString() || payment.id?.toString(),
        razorpayPaymentId: payment.razorpay_payment_id || payment.gateway_payment_id,
        ...(fee > 0 ? { cancellationFee: fee, originalAmount: fullAmount } : {})
      }
    });

    res.json({ action: 'refund_created', refund, amendment_outcomes: amendmentOutcomes });
  } catch (error: any) {
    if (error.code === '23505') { // Postgres unique violation on ux_refund_idempotency
      const existing = await RefundRepository.findByIdempotency(
        req.body.booking_id,
        (req.headers['x-idempotency-key'] as string) || `${req.body.booking_id}:${req.body.reason}`
      );
      res.json({ action: 'already_exists', refund: existing });
      return;
    }
    res.status(500).json({ message: error.message });
  }
};

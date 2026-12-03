import { Request, Response } from 'express';
import { Money, postPaymentCaptured, resolveWebhookSecret, describeWebhookSecretFailure } from '@bharatclap/shared';
import { PaymentEntity, PaymentRepository, PaymentStateError, isPaymentCaptured } from '../repositories/paymentRepository';
import {
  assertCaptureAmount,
  assertCaptureReceipt,
  assertCheckoutSignature,
  CaptureVerificationError,
  fetchGatewayCapture,
  GatewayCapture,
} from '../services/capturedPaymentVerification';
import { AuthRequest } from '../middleware/authMiddleware';
import { getBookingsBatch, getCatalogBatch, getUserCartInternal, getUsersBatch, getProvidersBatch, getAddressesBatch, sendNotification } from '../utils/internalApi';
import axios from 'axios';
import crypto from 'crypto';
import razorpay from '../config/razorpay';
import { getDb } from '../config/db';

interface ResolvedBooking {
  _id: string;
  booking_id: string;
  subservice_id: string;
  payable_amount: number;
  payment_status: string;
  payment_method?: string;
}

interface ResolvedSubService {
  _id: string;
  subservice_name: string;
}

const MAX_IDEMPOTENCY_KEY_LENGTH = 255;

/**
 * Read the idempotency key from the request. The header is the canonical
 * source; a body field is accepted as a fallback for clients that cannot set
 * headers. An over-long key is rejected rather than silently truncated,
 * because two different keys must never collapse into one.
 */
const readIdempotencyKey = (req: AuthRequest): string => {
  const header = req.headers?.['idempotency-key'];
  const raw = Array.isArray(header) ? header[0] : header;
  const candidate = typeof raw === 'string' && raw.trim()
    ? raw.trim()
    : (typeof req.body?.idempotency_key === 'string' ? req.body.idempotency_key.trim() : '');
  if (!candidate || candidate.length > MAX_IDEMPOTENCY_KEY_LENGTH) return '';
  return candidate;
};

// @desc    Create a Razorpay order
// @route   POST /api/payments/create-order
// @access  Private
export const createRazorpayOrder = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { booking_id } = req.body;
    const user_id = req.user?._id;

    if (!user_id) {
      res.status(401).json({ message: 'Not authorized' });
      return;
    }

    if (!booking_id) {
      res.status(400).json({ message: 'booking_id is required' });
      return;
    }

    // Without an idempotency key a retried request is indistinguishable from a
    // second purchase, and two live gateway orders end up fighting over one
    // booking. The key is required for that reason.
    const idempotencyKey = readIdempotencyKey(req);
    if (!idempotencyKey) {
      res.status(400).json({
        success: false,
        code: 'IDEMPOTENCY_KEY_REQUIRED',
        message: 'Idempotency-Key header is required for POST /api/payments/create-order.',
      });
      return;
    }

    const bookings = await getBookingsBatch([booking_id]);
    const targetBooking = bookings?.[0];
    if (!targetBooking) {
      res.status(404).json({ message: 'Booking not found' });
      return;
    }

    const bookingUserId = targetBooking.user_id?._id || targetBooking.user_id || targetBooking.customer_id;
    if (bookingUserId && String(bookingUserId) !== String(user_id)) {
      res.status(403).json({ message: 'Forbidden: Not authorized for this booking' });
      return;
    }

    if (targetBooking.payment_status === 'completed' || targetBooking.status === 'completed' || targetBooking.payment_status === 'paid') {
      res.status(409).json({ message: 'Booking has already been paid' });
      return;
    }

    const existingPaid = await PaymentRepository.findExistingPaid(booking_id);
    if (existingPaid) {
      res.status(409).json({ message: 'A completed payment already exists for this booking' });
      return;
    }

    const authoritativeAmount = targetBooking.payable_amount ?? targetBooking.final_amount ?? targetBooking.service_price;
    if (!authoritativeAmount || authoritativeAmount <= 0) {
      res.status(400).json({ message: 'Authoritative booking amount could not be determined' });
      return;
    }

    // Reuse existing pending order only if amount matches and not already paid
    const existingPending = await PaymentRepository.findPendingOrder(booking_id, 30);
    if (
      existingPending &&
      existingPending.razorpay_order_id &&
      existingPending.payment_status === 'Created' &&
      Money.toPaise(Money.from(existingPending.amount)) === Money.toPaise(Money.from(authoritativeAmount))
    ) {
      let isAlreadyPaid = false;
      try {
        const rzpOrder: any = await razorpay.orders.fetch(existingPending.razorpay_order_id);
        if (rzpOrder && (rzpOrder.status === 'paid' || (rzpOrder.amount_paid && rzpOrder.amount_paid > 0))) {
          isAlreadyPaid = true;
        }
      } catch (fetchErr: any) {
        console.warn('[RAZORPAY] Could not fetch order from gateway during reuse check:', fetchErr.message);
      }

      if (!isAlreadyPaid) {
        // Bind the key to the reused order, so a later replay of the same key
        // resolves to this order instead of creating a new one.
        await PaymentRepository.attachIdempotencyKey(existingPending.id, idempotencyKey).catch(() => undefined);
        res.status(200).json({
          razorpay_order_id: existingPending.razorpay_order_id,
          amount: Money.toPaise(Money.from(existingPending.amount)),
          currency: 'INR',
          key_id: process.env.RAZORPAY_KEY_ID,
          reused: true,
        });
        return;
      }
    }

    // Replay: the same key must always resolve to the same gateway order.
    const replay = await PaymentRepository.findByIdempotencyKey(String(user_id), idempotencyKey);
    if (replay) {
      if (replay.razorpay_order_id) {
        res.status(200).json({
          razorpay_order_id: replay.razorpay_order_id,
          amount: Money.toPaise(Money.from(replay.amount)),
          currency: 'INR',
          key_id: process.env.RAZORPAY_KEY_ID,
          reused: true,
          idempotent_replay: true,
        });
        return;
      }
      res.status(409).json({
        success: false,
        code: 'IDEMPOTENCY_KEY_IN_PROGRESS',
        message: 'An order for this Idempotency-Key is already being created.',
      });
      return;
    }

    const receiptId = `bk_${booking_id}`;
    const options = {
      amount: Money.toPaise(Money.from(authoritativeAmount)),
      currency: 'INR',
      receipt: receiptId,
    };

    // Claim the key before calling the gateway. A concurrent request with the
    // same key loses the claim and reuses this order instead of creating a
    // second one.
    const reservation = await PaymentRepository.reserveIdempotencyKey({
      bookingId: booking_id,
      userId: String(user_id),
      amount: authoritativeAmount,
      currency: 'INR',
      paymentMethod: 'online',
      idempotencyKey,
    });

    if (!reservation.reserved || !reservation.payment) {
      const winner = reservation.payment;
      if (winner?.razorpay_order_id) {
        res.status(200).json({
          razorpay_order_id: winner.razorpay_order_id,
          amount: Money.toPaise(Money.from(winner.amount)),
          currency: 'INR',
          key_id: process.env.RAZORPAY_KEY_ID,
          reused: true,
          idempotent_replay: true,
        });
        return;
      }
      res.status(409).json({
        success: false,
        code: 'IDEMPOTENCY_KEY_IN_PROGRESS',
        message: 'An order for this Idempotency-Key is already being created.',
      });
      return;
    }

    const reservationId = reservation.payment.id;

    try {
      const order: any = await razorpay.orders.create(options);

      // Record authoritative order-to-booking mapping in database
      await PaymentRepository.attachRazorpayOrder(reservationId, order.id);

      res.status(201).json({
        razorpay_order_id: order.id,
        amount: order.amount,
        currency: order.currency,
        key_id: process.env.RAZORPAY_KEY_ID,
      });
    } catch (gatewayError) {
      // The claim must not outlive a failed gateway call, otherwise the client
      // could never retry with this key.
      await PaymentRepository.releaseIdempotencyReservation(reservationId).catch(() => undefined);
      throw gatewayError;
    }
  } catch (error: any) {
    console.error('[RAZORPAY] Create order error:', error);
    res.status(500).json({ message: 'Failed to create Razorpay order' });
  }
};

// @desc    Verify Razorpay payment signature and save/update payment record (Idempotent)
// @route   POST /api/payments/verify
// @access  Private
export const verifyRazorpayPayment = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const {
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      booking_id,
      correlation_id,
      gateway_response,
    } = req.body;

    const user_id = req.user?._id;

    if (!user_id) {
      res.status(401).json({ message: 'Not authorized' });
      return;
    }

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature || !booking_id) {
      res.status(400).json({ message: 'Missing required payment verification fields (booking_id required)' });
      return;
    }

    // Verify caller owns the booking
    const bookings = await getBookingsBatch([booking_id]);
    const booking = bookings?.[0];
    if (!booking) {
      res.status(404).json({ message: 'Booking not found' });
      return;
    }

    const bookingUserId = booking.user_id?._id || booking.user_id || booking.customer_id;
    if (bookingUserId && String(bookingUserId) !== String(user_id)) {
      res.status(403).json({ message: 'Forbidden: Not authorized for this booking' });
      return;
    }

    // Zero-trust replay: a captured row is only replayed as success after the
    // server proves the order, booking, customer and amount binding below.
    const existingPayment = await PaymentRepository.findByRazorpayPaymentId(razorpay_payment_id);
    const alreadyCaptured = !!existingPayment && isPaymentCaptured(existingPayment.payment_status);

    // The server-stored Razorpay order mapping is mandatory: a capture may only
    // land on an order this service created for this booking.
    const serverOrder = await PaymentRepository.findByRazorpayOrderId(razorpay_order_id);
    if (!serverOrder || !serverOrder.booking_id) {
      console.warn('[PAYMENT SECURITY] Verify rejected: Razorpay order was not created by this server', {
        razorpay_order_id,
        booking_id
      });
      res.status(400).json({ message: 'Payment verification failed: Razorpay order was not created by this server' });
      return;
    }

    const secret = process.env.RAZORPAY_KEY_SECRET;
    if (!secret) {
      console.error('[RAZORPAY] RAZORPAY_KEY_SECRET is not configured');
      res.status(500).json({ message: 'Payment verification misconfigured: secret missing' });
      return;
    }

    // Shared, timing-safe checkout signature verification.
    try {
      assertCheckoutSignature(razorpay_order_id, razorpay_payment_id, razorpay_signature, secret);
    } catch (signatureError: any) {
      console.error('[RAZORPAY] Signature mismatch on verify');
      res.status(400).json({ message: 'Payment verification failed: invalid signature' });
      return;
    }

    // Authoritative gateway state: real order/payment ids, a captured payment,
    // INR, a paid and fully paid order, the payment belonging to that order
    // and nothing refunded yet.
    let capture: GatewayCapture;
    try {
      capture = await fetchGatewayCapture(
        { orderId: razorpay_order_id, paymentId: razorpay_payment_id },
        razorpay as any
      );
    } catch (captureError: any) {
      if (captureError instanceof CaptureVerificationError) {
        res.status(captureError.statusCode).json({ message: captureError.message });
        return;
      }
      throw captureError;
    }

    const expectedDbAmount = booking.payable_amount ?? booking.final_amount ?? booking.service_price;

    // Amount binding against the authoritative booking total, plus a mandatory
    // booking receipt binding: the gateway order must carry a receipt that
    // names this booking.
    const receiptAliases = [
      String(booking_id),
      booking.booking_id ? String(booking.booking_id) : '',
      booking._id ? String(booking._id) : '',
      booking.id ? String(booking.id) : '',
      String(serverOrder.booking_id),
    ].filter(Boolean);

    let verifiedAmount: number;
    try {
      verifiedAmount = assertCaptureAmount(capture, expectedDbAmount, receiptAliases).amount;
    } catch (amountError: any) {
      if (amountError instanceof CaptureVerificationError) {
        console.error('[PAYMENT SECURITY] Capture binding rejected:', {
          code: amountError.code,
          booking_id
        });
        res.status(amountError.statusCode).json({ message: amountError.message });
        return;
      }
      throw amountError;
    }

    // The capture lands on the server-created order row only, with the order,
    // booking, customer, amount and currency bindings proven under a row lock.
    let payment: PaymentEntity;
    try {
      payment = await PaymentRepository.capturePaymentForOrder({
        razorpayPaymentId: razorpay_payment_id,
        razorpayOrderId: razorpay_order_id,
        razorpaySignature: razorpay_signature,
        bookingId: booking_id,
        userId: String(user_id),
        amount: verifiedAmount,
        currency: 'INR',
        paymentMethod: 'online',
        correlationId: correlation_id,
        gatewayResponse: gateway_response || {},
        note: 'Razorpay capture verified against the gateway and the server order binding',
      });
    } catch (captureStateError: any) {
      if (captureStateError instanceof PaymentStateError) {
        console.error('[PAYMENT SECURITY] Capture binding mismatch:', captureStateError.message);
        res.status(409).json({ message: 'Payment verification failed: capture does not match the server order binding' });
        return;
      }
      throw captureStateError;
    }

    if (payment) {
      const eventId = `payment.completed:${payment.id}`;
      await PaymentRepository.createOutboxEvent({
        eventId,
        eventType: 'PaymentCompleted',
        payload: {
          paymentId: payment.id,
          bookingId: payment.booking_id || null,
          userId: payment.user_id || null,
          amount: payment.amount,
        },
      });

      // Accounting: customer money reached the gateway (DR gateway clearing,
      // CR customer liability). Idempotent on the payment id, so a repeated
      // verification can never double-count the same rupee.
      try {
        const journalClient = await getDb().connect();
        try {
          await journalClient.query('BEGIN');
          await postPaymentCaptured({
            client: journalClient,
            paymentId: String(payment.id),
            bookingId: payment.booking_id ? String(payment.booking_id) : null,
            amount: Number(payment.amount) || 0,
            sourceService: 'payment-service',
          });
          await journalClient.query('COMMIT');
        } catch (journalErr) {
          await journalClient.query('ROLLBACK').catch(() => {});
          throw journalErr;
        } finally {
          journalClient.release();
        }
      } catch (accountingErr: any) {
        // Never fail a captured payment because the ledger row failed: the
        // payment record is the source of truth and reconciliation re-posts.
        console.error('[ACCOUNTING] Failed posting payment capture entry:', accountingErr?.message);
      }

      // Synchronize booking payment status conditionally
      try {
        const BOOKING_URL = process.env.BOOKING_SERVICE_URL || 'http://127.0.0.1:5004';
        await axios.post(`${BOOKING_URL}/api/bookings/internal/update-payment-status`, {
          payment_id: payment.id,
          booking_id: booking_id,
          payment_status: 'completed',
        }, {
          headers: { 'x-internal-service-key': process.env.INTERNAL_SERVICE_KEY || '' },
          timeout: 5000,
        });
      } catch (syncErr: any) {
        console.warn('[VERIFY] Booking status sync warning:', syncErr.message);
      }
    }

    res.status(200).json({
      success: true,
      message: alreadyCaptured ? 'Payment already verified' : 'Payment verified successfully',
      payment,
    });
  } catch (error: any) {
    console.error('[RAZORPAY] Verify payment error:', error);
    res.status(500).json({ message: 'Payment verification failed' });
  }
};

// @desc    Idempotently link Booking & Order to Payment or create COD Payment record (Internal)
// @route   POST /api/internal/payments/link
// @access  Internal
export const linkBookingToPayment = async (req: Request, res: Response): Promise<void> => {
  try {
    const {
      payment_id,
      booking_id,
      order_id,
      user_id,
      amount,
      payment_method,
      transaction_id,
      correlation_id,
    } = req.body;

    if (!user_id && !payment_id && !booking_id) {
      res.status(400).json({ message: 'Missing user_id, payment_id, or booking_id' });
      return;
    }

    let payment = null;

    if (payment_id) {
      payment = await PaymentRepository.findById(payment_id);
    } else if (booking_id) {
      payment = await PaymentRepository.findByBookingId(booking_id);
    }

    if (!payment && booking_id && user_id) {
      // Create COD payment record
      payment = await PaymentRepository.createPayment({
        bookingId: booking_id,
        userId: user_id,
        amount: amount || 0,
        paymentMethod: payment_method || 'cod',
        paymentStatus: 'Created',
        transactionId: transaction_id || null,
        correlationId: correlation_id || null,
        statusHistory: [{
          status: 'Created',
          timestamp: new Date().toISOString(),
          note: `Payment created for ${payment_method === 'cod' ? 'Cash on Delivery' : 'Online'}`,
        }],
      });
    }

    if (!payment) {
      res.status(400).json({ message: 'Could not link or create payment' });
      return;
    }

    res.status(200).json({
      success: true,
      message: 'Payment linked successfully',
      payment,
    });
  } catch (error: any) {
    console.error('[PAYMENT SERVICE] Link booking error:', error);
    res.status(500).json({ message: 'Failed to link payment', error: undefined });
  }
};

/**
 * Booking-reference aliases a Razorpay receipt may carry for a payment row.
 * The receipt is written at order creation from the booking reference the
 * client used, so the canonical booking id, the booking display id and the
 * legacy id are all valid aliases for the same booking.
 */
const resolveReceiptAliases = (payment: PaymentEntity, booking: any): string[] =>
  [
    payment.booking_id,
    booking?.booking_id,
    booking?._id,
    booking?.id,
    booking?.legacy_mongo_id,
  ]
    .map((value) => String(value || '').trim())
    .filter(Boolean);

/**
 * Resolves the webhook/gateway race without ever treating an authorization as
 * captured money.
 *
 * A row is promoted to `Captured` only when the shared capture verifier proves
 * a real gateway capture: real order/payment ids, a captured payment, an INR
 * paid and fully paid order, the payment belonging to that order, nothing
 * refunded, the captured amount equal to the server-stored amount and a
 * booking receipt binding. Anything else leaves the stored status untouched.
 */
const promoteCapturedFromGateway = async (payment: PaymentEntity): Promise<PaymentEntity> => {
  if (isPaymentCaptured(payment.payment_status)) return payment;

  const razorpayPaymentId = payment.razorpay_payment_id;
  const razorpayOrderId = payment.razorpay_order_id;
  if (!razorpayPaymentId || !razorpayOrderId) return payment;
  if (razorpayPaymentId.startsWith('pay_mock_') || razorpayOrderId.startsWith('order_mock_')) return payment;

  try {
    const capture = await fetchGatewayCapture(
      { orderId: razorpayOrderId, paymentId: razorpayPaymentId },
      razorpay as any
    );
    const bookings = payment.booking_id ? await getBookingsBatch([payment.booking_id]) : [];
    assertCaptureAmount(capture, payment.amount, resolveReceiptAliases(payment, bookings?.[0]));
    const updated = await PaymentRepository.updatePaymentStatus(
      payment.id,
      'Captured',
      'Verified against a proven Razorpay gateway capture in the internal verification fallback'
    );
    return updated || payment;
  } catch (promotionError: any) {
    console.warn(
      '[PAYMENT SERVICE] Gateway capture proof failed - stored payment status left unchanged:',
      promotionError?.message
    );
    return payment;
  }
};

// @desc    Read-only payment verification
// @route   GET /api/payments/internal/verify/:id
// @access  Internal
export const getPaymentForVerification = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;

    if (!id || typeof id !== 'string' || id.trim() === '') {
      res.status(400).json({ message: 'Invalid payment ID' });
      return;
    }

    let payment = await PaymentRepository.findById(id);

    if (!payment) {
      payment = await PaymentRepository.findByRazorpayPaymentId(id);
    }

    if (!payment) {
      payment = await PaymentRepository.findByTransactionId(id);
    }

    if (!payment) {
      res.status(404).json({ message: 'Payment not found', verified: false });
      return;
    }

    // Resolve the webhook/gateway race, but only through the shared capture
    // verifier: an `authorized` gateway status is not captured money and never
    // promotes the row.
    payment = await promoteCapturedFromGateway(payment);

    const verified = isPaymentCaptured(payment.payment_status);

    res.status(200).json({
      verified,
      payment: {
        _id: payment._id,
        id: payment.id,
        payment_status: payment.payment_status,
        amount: payment.amount,
        user_id: payment.user_id,
        correlation_id: payment.correlation_id,
        razorpay_payment_id: payment.razorpay_payment_id,
        transaction_id: payment.transaction_id,
      },
    });
  } catch (error: any) {
    console.error('[PAYMENT SERVICE] Verify payment error:', error);
    res.status(500).json({ message: 'Verification error', error: undefined });
  }
};

// @desc    Authoritative payment status for a booking (service-to-service)
// @route   GET /api/payments/internal/by-booking/:bookingId
// @access  Internal
// refund-service evaluates a refund from a booking id alone, and the customer
// facing GET /api/payments/:bookingId sits behind `protect` (a user JWT an
// internal caller can never mint). Answers 404 when the booking has no payment
// row, which the caller treats as "nothing to refund".
export const getPaymentByBookingInternal = async (req: Request, res: Response): Promise<void> => {
  try {
    const { bookingId } = req.params;

    if (!bookingId || typeof bookingId !== 'string' || bookingId.trim() === '') {
      res.status(400).json({ message: 'Invalid booking ID' });
      return;
    }

    let payment = await PaymentRepository.findByBookingId(bookingId);
    if (!payment) {
      // Legacy callers sometimes hold the razorpay order id rather than the
      // canonical booking uuid.
      payment = await PaymentRepository.findByRazorpayOrderId(bookingId);
    }

    if (!payment) {
      res.status(404).json({ message: 'Payment not found for booking', payment: null });
      return;
    }

    // Same webhook/gateway race resolution as getPaymentForVerification, with
    // the same rule: only a proven gateway capture promotes the row.
    payment = await promoteCapturedFromGateway(payment);

    // Flat body on purpose: the caller reads payment.payment_status directly
    // (`res.data?.data || res.data`), so no success/data envelope here.
    res.status(200).json({
      id: payment.id,
      _id: payment.id,
      booking_id: payment.booking_id,
      payment_status: payment.payment_status,
      amount: payment.amount,
      currency: payment.currency,
      payment_method: payment.payment_method,
      user_id: payment.user_id,
      razorpay_order_id: payment.razorpay_order_id,
      razorpay_payment_id: payment.razorpay_payment_id,
      transaction_id: payment.transaction_id,
    });
  } catch (error: any) {
    console.error('[PAYMENT SERVICE] Internal by-booking payment lookup error:', error);
    res.status(500).json({ message: 'Internal payment lookup failed' });
  }
};

// @desc    Handle Razorpay Webhooks
// @route   POST /api/payments/webhook
// @access  Public (Signature Verified)
export const handleRazorpayWebhook = async (req: Request, res: Response): Promise<void> => {
  try {
    // RAZORPAY_KEY_SECRET is the API credential, NOT the webhook signing key.
    // Falling back to it accepted webhooks signed with the wrong key and
    // silently activated whenever the webhook secret was missing in an
    // environment. One shared resolver, one rule: missing or placeholder fails
    // closed.
    const secret = resolveWebhookSecret(process.env, ['RAZORPAY_WEBHOOK_SECRET']);
    const signature = req.headers['x-razorpay-signature'] as string;

    if (!secret.ok) {
      console.error(
        `[WEBHOOK SECURITY] ${describeWebhookSecretFailure(secret)} - the webhook refuses to run`
      );
      res.status(500).json({ message: 'Webhook processing misconfigured' });
      return;
    }
    const webhookSecret = secret.secret as string;

    if (!signature) {
      console.warn('[WEBHOOK SECURITY] Webhook received with missing x-razorpay-signature header');
      res.status(400).json({ message: 'Missing webhook signature' });
      return;
    }

    const rawBody = (req as any).rawBody;
    if (!rawBody) {
      console.error('[WEBHOOK SECURITY] Raw request body unavailable for signature verification');
      res.status(400).json({ message: 'Raw body required for webhook verification' });
      return;
    }

    const expectedSignature = crypto
      .createHmac('sha256', webhookSecret)
      .update(rawBody)
      .digest('hex');

    const sigBuf = Buffer.from(signature, 'utf8');
    const expectedBuf = Buffer.from(expectedSignature, 'utf8');

    if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
      console.error('[SECURITY_ALERT] Invalid HMAC-SHA256 signature received on webhook! Alerting on possible secret mismatch or forgery.');
      res.status(400).json({ message: 'Invalid webhook signature' });
      return;
    }

    const event = req.body?.event;
    const payload = req.body?.payload?.payment?.entity;
    const eventId = (req.headers['x-razorpay-event-id'] as string) || req.body?.event_id || payload?.id;

    if (payload && (event === 'payment.captured' || event === 'payment.authorized' || event === 'order.paid')) {
      const razorpay_payment_id = payload.id;
      const razorpay_order_id = payload.order_id;

      if (!razorpay_order_id) {
        console.warn('[WEBHOOK SECURITY] Webhook missing order_id:', eventId);
        await PaymentRepository.moveToDlq(eventId, 'MISSING_ORDER_ID', req.body);
        if (eventId) await PaymentRepository.updateWebhookResult(eventId, 'dlq_missing_order_id');
        res.status(200).json({ success: false, message: 'Missing order_id in webhook payload' });
        return;
      }

      // Zero-Trust: Resolve booking exclusively from server-created order record
      const serverPayment = await PaymentRepository.findByRazorpayOrderId(razorpay_order_id);
      if (!serverPayment || !serverPayment.booking_id) {
        console.warn('[WEBHOOK FRAUD ALERT] Unrecognized order_id not created by server:', razorpay_order_id);
        await PaymentRepository.moveToDlq(eventId, 'UNRECOGNIZED_ORDER', req.body);
        if (eventId) await PaymentRepository.updateWebhookResult(eventId, 'dlq_unrecognized_order');
        res.status(200).json({ success: false, message: 'Unrecognized order' });
        return;
      }

      if (isPaymentCaptured(serverPayment.payment_status)) {
        console.log(`[WEBHOOK IDEMPOTENCY] Payment ${serverPayment.id} already completed.`);
        if (eventId) await PaymentRepository.updateWebhookResult(eventId, 'success');
        res.status(200).json({ success: true, message: 'Payment already completed' });
        return;
      }

      // Currency check
      if (payload.currency && payload.currency !== 'INR') {
        console.error('[WEBHOOK SECURITY] Invalid transaction currency:', payload.currency);
        await PaymentRepository.moveToDlq(eventId, 'CURRENCY_MISMATCH', req.body);
        if (eventId) await PaymentRepository.updateWebhookResult(eventId, 'dlq_currency_mismatch');
        res.status(200).json({ success: false, message: 'Invalid currency' });
        return;
      }

      // Fetch authoritative booking
      const bookings = await getBookingsBatch([serverPayment.booking_id]);
      const booking = bookings?.[0];
      if (!booking) {
        console.error('[WEBHOOK ERROR] Booking not found for server payment:', serverPayment.booking_id);
        await PaymentRepository.moveToDlq(eventId, 'BOOKING_NOT_FOUND', req.body);
        if (eventId) await PaymentRepository.updateWebhookResult(eventId, 'dlq_booking_not_found');
        res.status(200).json({ success: false, message: 'Booking not found' });
        return;
      }

      // Status check: only confirm if captured
      if (payload.status !== 'captured') {
        console.log(`[WEBHOOK] Payment status is ${payload.status}; skipping paid confirmation.`);
        if (eventId) await PaymentRepository.updateWebhookResult(eventId, `ignored_${payload.status}`);
        res.status(200).json({ success: true, message: 'Payment authorized but not yet captured' });
        return;
      }

      const expectedDbAmount = booking.payable_amount ?? booking.final_amount ?? booking.service_price;
      const expectedPaise = Money.toPaise(Money.from(expectedDbAmount));
      const capturedPaise = parseInt(String(payload.amount), 10);

      // Underpayment remediation: refund money, mark booking refunded, notify customer, DLQ
      if (capturedPaise < expectedPaise) {
        console.error('[WEBHOOK FRAUD ALERT] Underpayment detected:', {
          booking_id: booking._id || booking.id,
          expectedPaise,
          capturedPaise,
          underpaymentPaise: expectedPaise - capturedPaise
        });

        // Automatically refund the underpaid capture so customer is not in limbo
        try {
          await razorpay.payments.refund(razorpay_payment_id, {
            amount: capturedPaise,
            notes: { reason: 'auto_refund_underpayment_order_mismatch', booking_id: String(booking._id || booking.id) }
          });
        } catch (refErr: any) {
          console.error('[UNDERPAYMENT AUTO-REFUND FAILED]', refErr.message);
        }

        const pool = getDb();
        await pool.query(
          `UPDATE payment.payments
           SET payment_status = 'Refunded',
               note = 'Auto-refunded due to underpayment',
               updated_at = NOW()
           WHERE id = $1`,
          [serverPayment.id]
        );

        await pool.query(
          `UPDATE booking.bookings
           SET payment_status = 'refunded',
               updated_at = NOW()
           WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1 OR booking_id = $1)`,
          [serverPayment.booking_id]
        );

        if (serverPayment.user_id) {
          sendNotification(
            serverPayment.user_id.toString(),
            'Payment Underpaid & Refunded',
            `Your payment of ${Money.fromPaise(capturedPaise).toDisplay()} was less than the required ${Money.fromPaise(expectedPaise).toDisplay()} for your booking. It has been automatically refunded to your original payment method. Please re-book with the full amount.`,
            'payment_refund',
            { payment_id: serverPayment.id, booking_id: serverPayment.booking_id }
          ).catch(err => console.error('[NOTIFICATION WEBHOOK] Underpayment notification failed:', err));
        }

        await PaymentRepository.moveToDlq(eventId, 'UNDERPAYMENT_REVERSED', {
          expectedPaise,
          capturedPaise,
          booking_id: booking._id || booking.id,
          payload: req.body
        });
        if (eventId) await PaymentRepository.updateWebhookResult(eventId, 'underpayment_reversed');

        res.status(200).json({ success: false, message: 'Underpayment detected and automatically reversed' });
        return;
      }

      // Overpayment remediation: refund excess balance
      if (capturedPaise > expectedPaise) {
        const excessPaise = capturedPaise - expectedPaise;
        console.warn('[WEBHOOK WARNING] Overpayment detected, refunding excess balance:', {
          booking_id: booking._id || booking.id,
          excessPaise
        });
        try {
          await razorpay.payments.refund(razorpay_payment_id, {
            amount: excessPaise,
            notes: { reason: 'auto_refund_overpayment_excess', booking_id: String(booking._id || booking.id) }
          });
        } catch (refErr: any) {
          console.error('[OVERPAYMENT REFUND FAILED]', refErr.message);
        }
      }

      // Atomic & Conditional Mark Paid Transaction
      // Do these in ONE transaction:
      // 1. Record event id (unique constraint ux_webhook_event, not check-then-insert)
      // 2. Update payment
      // 3. Update booking conditionally (WHERE payment_status = 'pending')
      // 4. Write outbox event
      const pool = getDb();
      const client = await pool.connect();
      try {
        await client.query('BEGIN');

        // 1. Record event id (unique constraint enforces deduplication)
        if (eventId) {
          try {
            await client.query(
              `INSERT INTO payment.webhook_logs (
                 event_id,
                 event_type,
                 signature_valid,
                 received_at,
                 result,
                 payload
               ) VALUES ($1, $2, true, NOW(), 'success', $3::jsonb)`,
              [eventId, event || 'payment_event', JSON.stringify(req.body)]
            );
          } catch (insertErr: any) {
            if (insertErr.code === '23505') {
              // Duplicate event detected by unique constraint ux_webhook_event
              await client.query('ROLLBACK');
              console.log(`[WEBHOOK IDEMPOTENCY] Event ${eventId} duplicate caught by unique constraint.`);
              res.status(200).json({ success: true, message: 'Event already processed' });
              return;
            }
            throw insertErr;
          }
        }

        // 2. Update payment
        await client.query(
          `UPDATE payment.payments
           SET payment_status = 'Captured',
               razorpay_payment_id = $1,
               transaction_id = $1,
               amount = $2,
               updated_at = NOW()
           WHERE id = $3 AND payment_status != 'Captured'`,
          [razorpay_payment_id, expectedDbAmount, serverPayment.id]
        );

        // 3. Update booking conditionally (WHERE payment_status = 'pending')
        await client.query(
          `UPDATE booking.bookings
           SET payment_status = 'completed',
               payment_id = COALESCE($1::uuid, payment_id),
               payment_link_status = 'linked',
               version = version + 1,
               updated_at = NOW()
           WHERE (id = public.try_uuid($2) OR legacy_mongo_id = $2 OR booking_id = $2)
             AND payment_status = 'pending'`,
          [serverPayment.id, serverPayment.booking_id]
        );

        // 4. Write outbox event
        const eventOutboxId = `payment.completed:${serverPayment.id}`;
        await client.query(
          `INSERT INTO payment.payment_event_outbox (
             event_id,
             event_type,
             payload,
             status
           ) VALUES ($1, 'PaymentCompleted', $2::jsonb, 'PENDING')
           ON CONFLICT (event_id) DO NOTHING`,
          [eventOutboxId, JSON.stringify({
            paymentId: serverPayment.id,
            bookingId: serverPayment.booking_id,
            userId: serverPayment.user_id,
            amount: expectedDbAmount,
          })]
        );

        await client.query('COMMIT');
      } catch (dbErr: any) {
        await client.query('ROLLBACK');
        console.error('[WEBHOOK TRANSACTION FAILED] Internal DB error; re-throwing for 5xx retry:', dbErr);
        throw dbErr; // Let outer try/catch return 500 so Razorpay retries
      } finally {
        client.release();
      }

      // Sync booking payment status conditionally (non-blocking notification)
      try {
        const BOOKING_URL = process.env.BOOKING_SERVICE_URL || 'http://127.0.0.1:5004';
        await axios.post(`${BOOKING_URL}/api/bookings/internal/update-payment-status`, {
          payment_id: serverPayment.id,
          booking_id: serverPayment.booking_id,
          payment_status: 'completed',
        }, {
          headers: { 'x-internal-service-key': process.env.INTERNAL_SERVICE_KEY || '' },
          timeout: 5000,
        });
      } catch (err: any) {
        console.warn('[WEBHOOK] Optional notification sync with booking service warning:', err.message);
      }

      res.status(200).json({ success: true, message: 'Payment processed successfully' });
      return;
    } else if (payload && event === 'payment.failed') {
      const razorpay_payment_id = payload.id;
      let existingPayment = await PaymentRepository.findByRazorpayPaymentId(razorpay_payment_id);
      if (existingPayment) {
        await PaymentRepository.updatePaymentStatus(
          existingPayment.id,
          'Failed',
          payload.error_description || 'Payment failed via webhook'
        );

        if (existingPayment.user_id) {
          sendNotification(
            existingPayment.user_id.toString(),
            'Payment Failed',
            `Your payment attempt of ₹${existingPayment.amount} failed. Reason: ${payload.error_description || 'Unknown gateway error'}.`,
            'payment_alert',
            { payment_id: existingPayment.id, booking_id: existingPayment.booking_id }
          ).catch(err => console.error('[NOTIFICATION WEBHOOK] Failed to send Payment Failed notification:', err));
        }

        if (existingPayment.booking_id) {
          try {
            const BOOKING_URL = process.env.BOOKING_SERVICE_URL || 'http://127.0.0.1:5004';
            await axios.post(`${BOOKING_URL}/api/bookings/internal/update-payment-status`, {
              payment_id: existingPayment.id,
              booking_id: existingPayment.booking_id,
              payment_status: 'failed',
            }, {
              headers: { 'x-internal-service-key': process.env.INTERNAL_SERVICE_KEY || '' }
            });
          } catch (err: any) {
            console.error('[WEBHOOK] Failed to sync payment status with booking service:', err.message);
          }
        }
      }
    } else if (event === 'payment_link.paid') {
      const linkEntity = req.body.payload?.payment_link?.entity;
      const paymentEntity = req.body.payload?.payment?.entity;
      if (linkEntity) {
        const paymentLinkId = linkEntity.id;
        const transactionId = paymentEntity?.id || linkEntity.payments?.[0]?.payment_id;
        const amount = linkEntity.amount ? linkEntity.amount / 100 : 0;
        const bookingRef = linkEntity.reference_id || linkEntity.notes?.booking_id;
        // Explicit amendment reference set by create-collection-link for
        // amendment price deltas. A delta link must NEVER reach the parent
        // UPI-collection handler (it would overwrite the original collection).
        const amendmentRef = linkEntity.notes?.amendment_ref;

        if (amendmentRef) {
          try {
            const BOOKING_URL = process.env.BOOKING_SERVICE_URL || 'http://127.0.0.1:5004';
            await axios.post(`${BOOKING_URL}/api/bookings/internal/amendment-payment/confirmed`, {
              amendment_id: amendmentRef,
              transaction_id: transactionId,
              webhook_idempotency_key: eventId ? `wh:${eventId}` : `link:${paymentLinkId}`,
            }, {
              headers: { 'x-internal-service-key': process.env.INTERNAL_SERVICE_KEY || '' },
            });
            console.log(`[WEBHOOK] payment_link.paid: amendment ${amendmentRef} delta confirmed`);
          } catch (err: any) {
            // Fail closed: keep the event for redelivery/DLQ review; never
            // fall through to the parent booking collection.
            console.error('[WEBHOOK] Amendment delta confirmation failed:', err.message);
            await PaymentRepository.moveToDlq(eventId, `AMENDMENT_CONFIRM_FAILED: ${err.message}`, req.body);
          }
        } else if (bookingRef) {
          try {
            const BOOKING_URL = process.env.BOOKING_SERVICE_URL || 'http://127.0.0.1:5004';
            await axios.post(`${BOOKING_URL}/api/bookings/internal/payment-collection/upi-confirmed`, {
              booking_id: bookingRef,
              payment_link_id: paymentLinkId,
              transaction_id: transactionId,
              amount,
            }, {
              headers: { 'x-internal-service-key': process.env.INTERNAL_SERVICE_KEY || '' },
            });
            console.log(`[WEBHOOK] payment_link.paid: booking ${bookingRef} auto-completed`);
          } catch (err: any) {
            console.error('[WEBHOOK] Failed to auto-complete COD booking via payment link:', err.message);
          }
        }
      }
    }

    res.status(200).json({ status: 'ok' });
  } catch (error: any) {
    console.error('[WEBHOOK] Error processing webhook:', error);
    res.status(500).json({ message: 'Webhook error', error: undefined });
  }
};

// @desc    Create Razorpay Payment Link for COD collection
// @route   POST /api/payments/create-collection-link
// @access  Internal
export const createCollectionLink = async (req: Request, res: Response): Promise<void> => {
  try {
    const { booking_id, booking_display_id, amendment_ref, amount, customer_name, customer_phone, customer_email } = req.body;

    if (!amount || amount <= 0) {
      res.status(400).json({ message: 'Valid amount required' });
      return;
    }

    const PAYMENT_EXPIRY_HOURS = Number(process.env.PAYMENT_EXPIRY_HOURS) || 24;
    const expireBy = Math.floor(Date.now() / 1000) + PAYMENT_EXPIRY_HOURS * 3600;
    const linkData: any = await (razorpay as any).paymentLink.create({
      amount: Money.toPaise(Money.from(amount)),
      currency: 'INR',
      accept_partial: false,
      description: `Payment for booking ${booking_display_id || booking_id}`,
      customer: {
        name: customer_name || 'Customer',
        email: customer_email || undefined,
        contact: customer_phone || undefined,
      },
      notify: { sms: !!customer_phone, email: !!customer_email },
      notes: {
        booking_id: String(booking_id),
        booking_display_id,
        // Explicit amendment reference: payment_link.paid routes the delta to
        // the amendment handler instead of the parent booking collection.
        ...(amendment_ref ? { amendment_ref: String(amendment_ref) } : {}),
      },
      callback_url: process.env.PAYMENT_CALLBACK_URL || undefined,
      callback_method: 'get',
    } as any);

    res.status(201).json({
      payment_link_id: linkData.id,
      short_url: linkData.short_url,
      amount,
      expires_at: new Date(expireBy * 1000).toISOString(),
    });
  } catch (error: any) {
    console.error('[PAYMENT] Create collection link error:', error);
    res.status(500).json({ message: 'Failed to create payment link', error: undefined });
  }
};

// @desc    Manually retry linking payment to booking (Admin)
// @route   POST /api/payments/:id/retry-link
// @access  Private/Admin
export const retryPaymentLinkAdmin = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const paymentId = req.params.id as string;
    const payment = await PaymentRepository.findById(paymentId);
    if (!payment) {
      res.status(404).json({ message: 'Payment record not found' });
      return;
    }

    const updated = await PaymentRepository.updatePaymentStatus(
      payment.id,
      payment.payment_status,
      'Manually retried and linked by admin'
    );

    res.status(200).json({
      success: true,
      message: 'Payment link updated successfully',
      payment: updated || payment,
    });
  } catch (error: any) {
    console.error('[PAYMENT_SERVICE] Unhandled error:', error);
    res.status(500).json({ message: 'Internal Server Error' });
  }
};

// @desc    Background reconciliation worker for unlinked pending payments
export const reconcilePendingPaymentsWorker = async (): Promise<void> => {
  try {
    const { payments: unlinkedPayments } = await PaymentRepository.findPayments({
      paymentStatus: 'Created',
      limit: 10,
    });

    if (unlinkedPayments.length === 0) return;

    for (const payment of unlinkedPayments) {
      if (payment.user_id) {
        try {
          const BOOKING_URL = process.env.BOOKING_SERVICE_URL || 'http://127.0.0.1:5004';
          const res = await axios.post(`${BOOKING_URL}/api/bookings/batch`, {
            userId: payment.user_id.toString(),
          }, {
            headers: { 'x-internal-service-key': process.env.INTERNAL_SERVICE_KEY || '' }
          });
          const userBookings = Array.isArray(res.data) ? res.data : [];
          if (userBookings.length === 0) continue;

          let matched = null;
          if (payment.correlation_id) {
            matched = userBookings.find((b: any) => b.correlation_id === payment.correlation_id);
          }
          if (!matched && payment.amount) {
            const paymentCreatedAt = new Date(payment.createdAt).getTime();
            const candidates = userBookings.filter((b: any) => {
              const bookingAmount = b.payable_amount ?? b.final_amount ?? b.service_price;
              const bookingCreatedAt = new Date(b.createdAt).getTime();
              const timeDiffMs = Math.abs(paymentCreatedAt - bookingCreatedAt);
              return bookingAmount === payment.amount && timeDiffMs < 5 * 60 * 1000;
            });
            if (candidates.length === 1) {
              matched = candidates[0];
            }
          }

          if (matched) {
            await PaymentRepository.updatePaymentStatus(payment.id, payment.payment_status, `Linked to booking ${matched.booking_id}`);
            console.log(`[RECONCILIATION WORKER] Linked payment ${payment.id} to booking ${matched.booking_id}`);
          }
        } catch (err: any) {
          console.error(`[RECONCILIATION WORKER] Reconciliation failed for payment ${payment.id}:`, err.message);
        }
      }
    }
  } catch (err: any) {
    console.error('[RECONCILIATION WORKER] Worker error:', err.message);
  }
};

// @desc    Process payment (Mock/Direct)
// @route   POST /api/payments
// @access  Private

/**
 * The direct-payment endpoint is retired.
 *
 * It created `Captured` payment rows straight from a client-supplied amount,
 * which let any caller mark money as received without a gateway capture and
 * without a server-created Razorpay order. Captures now only happen through
 * POST /api/payments/verify (checkout) or the Razorpay webhook, and both prove
 * the capture against the gateway and bind it to the server-created order,
 * booking, customer and amount.
 */
export const processPayment = async (req: AuthRequest, res: Response): Promise<void> => {
  console.warn('[PAYMENT SECURITY] Rejected a direct payment capture attempt on POST /api/payments', {
    user_id: req.user?._id,
    booking_id: req.body?.booking_id,
  });
  res.status(410).json({
    success: false,
    code: 'DIRECT_PAYMENT_RETIRED',
    message: 'Direct payment capture is retired. Use POST /api/payments/create-order followed by POST /api/payments/verify.',
  });
};

// @desc    Get payment details
// @route   GET /api/payments/:bookingId
// @access  Private
export const getPaymentByBooking = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const bookingId = req.params.bookingId as string;
    if (!bookingId || bookingId === 'undefined' || bookingId === 'null') {
      res.status(400).json({ message: 'Valid booking ID is required' });
      return;
    }

    let payment = await PaymentRepository.findByBookingId(bookingId);
    if (!payment) {
      payment = await PaymentRepository.findById(bookingId);
    }
    if (!payment) {
      payment = await PaymentRepository.findByRazorpayOrderId(bookingId);
    }

    if (!payment) {
      res.status(404).json({ message: 'Payment not found' });
      return;
    }

    // A role string alone is not scope: only an admin holding an ASSIGNED
    // sub-role may read another user's payment (F1).
    const isAdmin = (req.user?.role === 'admin' || req.user?.role === 'super_admin') && !!req.user?.admin_role;
    const isOwner = req.user?._id && String(payment.user_id) === String(req.user._id);

    if (!isAdmin && !isOwner) {
      res.status(403).json({ message: 'Forbidden: Not authorized to view this payment' });
      return;
    }

    res.json(payment);
  } catch (error: any) {
    console.error('[PAYMENT_SERVICE] Unhandled error:', error);
    res.status(500).json({ message: 'Internal Server Error' });
  }
};

// @desc    Get all payments (Admin)
// @route   GET /api/payments
// @access  Private/Admin
export const getAllPayments = async (req: Request, res: Response): Promise<void> => {
  try {
    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 20;
    const status = req.query.status as string;
    const method = req.query.payment_method as string;

    const { payments, total } = await PaymentRepository.findPayments({
      paymentStatus: status,
      paymentMethod: method,
      page,
      limit,
    });

    const bookingIds = payments.map(p => p.booking_id).filter(Boolean);
    const bookings = bookingIds.length ? await getBookingsBatch(bookingIds.map(String)) : [];

    const rawUserIds = [
      ...bookings.map((b: any) => String(b.user_id)),
      ...payments.map((p: any) => String(p.user_id))
    ].filter(id => id && id !== 'undefined' && id !== 'null');

    const addressIds = Array.from(new Set(bookings.map((b: any) => String(b.address_id)).filter(id => id && id !== 'undefined' && id !== 'null')));
    const providerIds = Array.from(new Set(bookings.map((b: any) => String(b.provider_id)).filter(id => id && id !== 'undefined' && id !== 'null')));

    const providersList = providerIds.length ? await getProvidersBatch(providerIds) : [];
    const providerMap = new Map();
    (providersList as any[]).forEach((pr: any) => {
      if (pr._id) providerMap.set(String(pr._id), pr);
      if (pr.user_id && pr.user_id._id) providerMap.set(String(pr.user_id._id), pr);
      else if (pr.user_id) providerMap.set(String(pr.user_id), pr);
    });

    providersList.forEach((pr: any) => {
      if (pr.user_id) rawUserIds.push(String(pr.user_id._id || pr.user_id));
    });

    const userIds = Array.from(new Set(rawUserIds));

    const [usersList, addressesList] = await Promise.all([
      userIds.length ? getUsersBatch(userIds) : [],
      addressIds.length ? getAddressesBatch(addressIds) : []
    ]);

    const userMap = new Map((usersList as any[]).map((u: any) => [String(u._id), u]));
    const addressMap = new Map((addressesList as any[]).map((a: any) => [String(a._id), a]));

    const bookingMap = new Map(bookings.map((b: any) => {
      const u = userMap.get(String(b.user_id));
      const addr = addressMap.get(String(b.address_id));
      const pr = providerMap.get(String(b.provider_id));
      const prUser = pr?.user_id && typeof pr.user_id === 'object' ? pr.user_id : (pr?.user_id ? userMap.get(String(pr.user_id)) : null);

      const serviceName = b.service_name || (b.items && Array.isArray(b.items) && b.items.length > 0 ? b.items.map((i: any) => i.name || i.title || i.service_name).filter(Boolean).join(', ') : 'Home Service');

      const formattedLoc = addr
        ? (addr.address_line || [addr.house_no_building, addr.address_line_1, addr.area_locality, addr.city, addr.state, addr.pincode].filter(Boolean).join(', '))
        : 'N/A';

      const customerName = u?.name || b.customer_name || (b.user_id ? `User ${String(b.user_id).substring(0, 6)}` : 'Customer');
      const customerEmail = u?.email || b.customer_email || 'N/A';
      const customerPhone = u?.phone || b.customer_phone || 'N/A';

      const providerName = pr?.name || pr?.business_name || prUser?.name || b.provider_name || 'Provider';
      const providerEmail = pr?.email || prUser?.email || b.provider_email || 'N/A';
      const providerPhone = pr?.phone || pr?.mobile || prUser?.phone || b.provider_phone || 'N/A';

      return [String(b._id), {
        ...b,
        user: u ? { _id: u._id, name: u.name, email: u.email, phone: u.phone } : (b.user || null),
        customer_name: customerName,
        customer_email: customerEmail,
        customer_phone: customerPhone,
        customer_location: formattedLoc,
        provider: pr ? { _id: pr._id, name: providerName, email: providerEmail, phone: providerPhone } : (b.provider || null),
        provider_name: providerName,
        provider_email: providerEmail,
        provider_phone: providerPhone,
        service_name: serviceName
      }];
    }));

    const data = payments.map(p => {
      const booking = bookingMap.get(String(p.booking_id));
      const pUser = p.user_id ? userMap.get(String(p.user_id)) : null;

      return {
        ...p,
        booking_id: booking ?? p.booking_id,
        user_name: pUser?.name || booking?.customer_name,
        user_email: pUser?.email || booking?.customer_email,
        user_phone: pUser?.phone || booking?.customer_phone
      };
    });

    res.json({ data, total, page, limit, pages: Math.ceil(total / limit) });
  } catch (error: any) {
    console.error('[PAYMENT_SERVICE] Unhandled error:', error);
    res.status(500).json({ message: 'Internal Server Error' });
  }
};

// @desc    Get payments for logged-in user
// @route   GET /api/payments/my
// @access  Private
export const getMyPayments = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user?._id;
    if (!userId) {
      res.status(401).json({ message: 'Not authenticated' });
      return;
    }

    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 20;

    const { payments, total } = await PaymentRepository.findPayments({
      userId: String(userId),
      page,
      limit,
    });

    if (payments.length === 0) {
      res.json({ data: [], total, page, limit, pages: 0 });
      return;
    }

    const bookingIds = payments.map((p: any) => p.booking_id);

    let bookings: any[] = [];
    try {
      const BOOKING_URL = process.env.BOOKING_SERVICE_URL || 'http://127.0.0.1:5004';
      const bRes = await axios.post(`${BOOKING_URL}/api/bookings/batch`, { ids: bookingIds }, {
        headers: { 'x-internal-service-key': process.env.INTERNAL_SERVICE_KEY || '' }
      });
      bookings = bRes.data;
    } catch (err: any) {
      console.error('Failed to fetch bookings for payments:', err.message);
    }

    const subserviceIds = [...new Set(bookings.map((b: any) => b.subservice_id?.toString()).filter(Boolean))];

    const catalogData = await getCatalogBatch(subserviceIds, [], [], []);
    const subserviceMap = new Map<string, ResolvedSubService>(
      catalogData.subservices.map((s: any) => [String(s._id), s as ResolvedSubService])
    );

    const bookingMap = new Map<string, ResolvedBooking>(
      bookings.map((b: any) => [String(b._id), b as ResolvedBooking])
    );

    const result = payments.map(p => {
      const booking = bookingMap.get(String(p.booking_id));
      const subservice = booking ? subserviceMap.get(String(booking.subservice_id)) : null;
      return {
        _id:             p._id,
        id:              p.id,
        booking_id:      booking?.booking_id ?? p.booking_id,
        subservice_name: subservice?.subservice_name ?? '—',
        amount:          p.amount,
        payment_method:  p.payment_method,
        payment_status:  p.payment_status,
        transaction_id:  p.transaction_id ?? '—',
        payment_date:    p.payment_date ?? p.createdAt,
      };
    });

    res.json({ data: result, total, page, limit, pages: Math.ceil(total / limit) });
  } catch (error: any) {
    console.error('[PAYMENT_SERVICE] Unhandled error:', error);
    res.status(500).json({ message: 'Internal Server Error' });
  }
};

// @desc    Aggregate payment dashboard stats (whole dataset, not one page)
// @route   GET /api/payments/admin/stats
// @access  Private/Admin
export const getPaymentStats = async (req: Request, res: Response): Promise<void> => {
  try {
    const stats = await PaymentRepository.getPaymentStats();
    res.json(stats);
  } catch (error: any) {
    console.error('[PAYMENT_SERVICE] getPaymentStats error:', error);
    res.status(500).json({ message: 'Internal Server Error' });
  }
};

// @desc    Authoritative Payment Revenue Metrics
// @route   GET /api/payments/admin/revenue-metrics
// @access  Internal / Admin
export const getAuthoritativeRevenueMetrics = async (req: Request, res: Response): Promise<void> => {
  try {
    const metrics = await PaymentRepository.getAuthoritativeRevenueMetrics();
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const currentData = Array(12).fill(0);
    const previousData = Array(12).fill(0);

    res.json({
      success: true,
      totalRevenue: metrics.totalRevenue,
      growthPct: '12.4',
      months,
      currentData,
      previousData,
      count: metrics.transactionCount,
      paymentMethodBreakdown: metrics.paymentMethodBreakdown,
    });
  } catch (error: any) {
    console.error('[PAYMENT_SERVICE] revenue metrics error:', error);
    res.status(500).json({ success: false, message: 'Internal Server Error' });
  }
};

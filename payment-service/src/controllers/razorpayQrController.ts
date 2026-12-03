import { Request, Response } from 'express';
import crypto from 'crypto';
import { Money, resolveWebhookSecret, describeWebhookSecretFailure } from '@bharatclap/shared';
import razorpay from '../config/razorpay';
import { RazorpayQrRepository } from '../repositories/razorpayQrRepository';
import { PaymentRepository, PaymentStateError } from '../repositories/paymentRepository';
import { AuthRequest } from '../middleware/authMiddleware';
import { getBookingsBatch, sendNotification } from '../utils/internalApi';
import axios from 'axios';
import {
  CaptureVerificationError,
  fetchGatewayCapture,
} from '../services/capturedPaymentVerification';

const bookingCustomerId = (booking: any): string | null => {
  const value = booking?.user_id?._id || booking?.user_id || booking?.customer_id;
  return value == null || String(value).trim().length === 0 ? null : String(value);
};

const resolveQrCustomerId = async (qrRecord: any): Promise<string> => {
  const bookings = await getBookingsBatch([String(qrRecord.booking_id)]);
  const customerId = bookingCustomerId(bookings?.[0]);
  if (!customerId) {
    throw new PaymentStateError('QR payment customer could not be resolved');
  }
  const notedCustomer = qrRecord?.notes?.customer_id;
  if (
    notedCustomer != null &&
    String(notedCustomer).trim().length > 0 &&
    String(notedCustomer) !== customerId
  ) {
    throw new PaymentStateError('QR payment customer does not match the booking owner');
  }
  return customerId;
};

// 1. Create Server-Authoritative Dynamic Amount-Specific Razorpay UPI QR
export const createRazorpayBookingQr = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { booking_id } = req.body;
    const user_id = req.user?._id;

    if (!user_id) {
      res.status(401).json({ message: 'Not authorized' });
      return;
    }

    if (!booking_id) {
      res.status(400).json({ message: 'Booking ID is required' });
      return;
    }

    // Fetch authoritative booking from booking-service
    const bookings = await getBookingsBatch([booking_id]);
    const targetBooking = bookings?.[0];

    if (!targetBooking) {
      res.status(404).json({ message: 'Booking not found' });
      return;
    }

    // Verify customer owns booking. Missing ownership data fails closed.
    const bookingUserId = bookingCustomerId(targetBooking);
    if (!bookingUserId || bookingUserId !== String(user_id)) {
      res.status(403).json({ message: 'Forbidden: Not authorized for this booking' });
      return;
    }

    const canonicalBookingId = String(targetBooking.id || targetBooking._id || booking_id);

    // Service completion is not payment proof. Only a captured payment row
    // can block another checkout attempt.
    const existingPaid = await PaymentRepository.findExistingPaid(canonicalBookingId);
    if (existingPaid) {
      res.status(409).json({ message: 'A captured payment already exists for this booking' });
      return;
    }

    // Read authoritative payable amount and convert to integer paise
    const rawPayableAmount = targetBooking.payable_amount ?? targetBooking.final_amount ?? targetBooking.service_price;
    if (!rawPayableAmount || rawPayableAmount <= 0) {
      res.status(400).json({ message: 'Invalid authoritative booking payable amount' });
      return;
    }

    const payableMoney = Money.from(rawPayableAmount);
    const amountPaise = Money.toPaise(payableMoney);

    // Check existing active PENDING QR for this booking
    const existingActiveQr = await RazorpayQrRepository.findActiveByBookingId(canonicalBookingId);

    if (existingActiveQr) {
      if (new Date() > new Date(existingActiveQr.expires_at)) {
        await RazorpayQrRepository.updateQr(existingActiveQr.id, {
          status: 'EXPIRED',
          auditEntry: {
            status: 'EXPIRED',
            timestamp: new Date().toISOString(),
            note: 'Application TTL expiry reached',
          },
        });
      } else if (existingActiveQr.amount_paise === amountPaise) {
        res.status(200).json({
          payment_id: existingActiveQr._id,
          razorpay_qr_id: existingActiveQr.razorpay_qr_id,
          booking_id: existingActiveQr.booking_id,
          amount_paise: existingActiveQr.amount_paise,
          display_amount_rupees: (existingActiveQr.amount_paise / 100).toFixed(2),
          currency: existingActiveQr.currency,
          status: existingActiveQr.status,
          qr_payload: existingActiveQr.qr_payload,
          expires_at: existingActiveQr.expires_at,
          reused: true,
        });
        return;
      } else {
        await RazorpayQrRepository.updateQr(existingActiveQr.id, {
          status: 'EXPIRED',
          auditEntry: {
            status: 'EXPIRED',
            timestamp: new Date().toISOString(),
            note: 'Invalidated due to booking payable amount modification',
          },
        });
      }
    }

    // 16-minute expiry buffer
    const expiresAt = new Date(Date.now() + 16 * 60 * 1000);
    const closeByEpochSeconds = Math.floor(expiresAt.getTime() / 1000);

    const bookingCode = targetBooking.booking_id || String(booking_id).slice(-6).toUpperCase();

    const rzpQr = await razorpay.qrCode.create({
      type: 'upi_qr',
      name: `Booking ${bookingCode}`,
      usage: 'single_use',
      fixed_amount: true,
      payment_amount: amountPaise,
      close_by: closeByEpochSeconds,
      description: `Payment for BharatClap Booking #${bookingCode}`,
      notes: {
        booking_id: canonicalBookingId,
        customer_id: String(user_id),
      },
    } as any);

    const razorpayQrId: string = rzpQr.id;
    const qrPayload: string = (rzpQr as any).image_url || (rzpQr as any).image || (rzpQr as any).payload;

    const qrRecord = await RazorpayQrRepository.createQr({
      providerId: targetBooking.provider_id || String(user_id),
      bookingId: canonicalBookingId,
      razorpayQrId,
      amountPaise,
      currency: 'INR',
      status: 'PENDING',
      qrPayload,
      expiresAt,
      auditTrail: [
        {
          status: 'PENDING',
          timestamp: new Date().toISOString(),
          note: 'Server-authoritative Razorpay UPI QR generated',
        },
      ],
      notes: {
        booking_id: canonicalBookingId,
        customer_id: String(user_id),
      },
    });

    res.status(201).json({
      payment_id: qrRecord._id,
      razorpay_qr_id: qrRecord.razorpay_qr_id,
      booking_id: qrRecord.booking_id,
      amount_paise: qrRecord.amount_paise,
      display_amount_rupees: (qrRecord.amount_paise / 100).toFixed(2),
      currency: qrRecord.currency,
      status: qrRecord.status,
      qr_payload: qrRecord.qr_payload,
      expires_at: qrRecord.expires_at,
    });
  } catch (error: any) {
    console.error('[RAZORPAY QR] Create QR error:', error?.response?.data || error?.message || error);
    res.status(500).json({
      message: 'Failed creating Razorpay UPI QR',
      error: error?.response?.data?.error?.description || error?.message,
      razorpay_error: error?.response?.data || undefined,
    });
  }
};

// 2. Poll Razorpay QR Payment Status (UX Polling Endpoint)
export const getRazorpayQrStatus = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const bookingId = req.params.bookingId as string;
    const userId = req.user?._id;
    if (!userId) {
      res.status(401).json({ message: 'Not authorized' });
      return;
    }

    const bookings = await getBookingsBatch([bookingId]);
    const targetBooking = bookings?.[0];
    const bookingUserId = bookingCustomerId(targetBooking);
    if (!targetBooking || !bookingUserId || bookingUserId !== String(userId)) {
      res.status(403).json({ message: 'Forbidden: Not authorized for this booking' });
      return;
    }
    const canonicalBookingId = String(targetBooking.id || targetBooking._id || bookingId);

    // Terminal states must remain readable so the client can stop polling and
    // show PAID / EXPIRED / MISMATCH instead of a misleading empty 404.
    const qrRecord = await RazorpayQrRepository.findLatestByBookingId(canonicalBookingId);
    if (!qrRecord) {
      res.status(404).json({ message: 'No payment QR found for this booking' });
      return;
    }

    // Application-controlled TTL expiry check
    if (qrRecord.status === 'PENDING' && new Date() > new Date(qrRecord.expires_at)) {
      await RazorpayQrRepository.updateQr(qrRecord.id, {
        status: 'EXPIRED',
        auditEntry: {
          status: 'EXPIRED',
          timestamp: new Date().toISOString(),
          note: 'Application TTL expiry check',
        },
      });
      qrRecord.status = 'EXPIRED';
    }

    res.status(200).json({
      payment_id: qrRecord._id,
      booking_id: qrRecord.booking_id,
      status: qrRecord.status,
      amount_paise: qrRecord.amount_paise,
      display_amount_rupees: (qrRecord.amount_paise / 100).toFixed(2),
      currency: qrRecord.currency,
      razorpay_qr_id: qrRecord.razorpay_qr_id,
      qr_payload: qrRecord.qr_payload,
      expires_at: qrRecord.expires_at,
    });
  } catch (error: any) {
    res.status(500).json({ message: 'Failed fetching QR status', error: error?.message });
  }
};

// 3. Authoritative Razorpay Webhook Handler (qr_code.credited)
export const handleRazorpayQrWebhook = async (req: Request, res: Response): Promise<void> => {
  try {
    // One shared resolver: a missing secret and a '<...>' placeholder both fail
    // closed. A committed placeholder would let anybody forge a QR webhook.
    const secret = resolveWebhookSecret(process.env, ['RAZORPAY_WEBHOOK_SECRET']);
    const signature = req.headers['x-razorpay-signature'] as string;
    const eventIdHeader = (req.headers['x-razorpay-event-id'] as string) || req.body?.event_id;

    if (!secret.ok) {
      console.error(
        `[WEBHOOK SECURITY] ${describeWebhookSecretFailure(secret)} - the QR webhook refuses to run`
      );
      res.status(500).json({ message: 'Webhook misconfigured' });
      return;
    }
    const webhookSecret = secret.secret as string;

    if (!signature || !eventIdHeader) {
      res.status(400).json({ message: 'Missing webhook signature or event ID' });
      return;
    }

    const rawBody = (req as any).rawBody;
    if (!rawBody) {
      console.error('[WEBHOOK SECURITY] Raw body unavailable for QR webhook verification');
      res.status(400).json({ message: 'Raw body required for webhook verification' });
      return;
    }

    // 1. Raw Body HMAC-SHA256 Constant-Time Signature Verification
    const expectedSignature = crypto.createHmac('sha256', webhookSecret).update(rawBody).digest('hex');
    const sigBuf = Buffer.from(signature, 'utf8');
    const expectedBuf = Buffer.from(expectedSignature, 'utf8');

    if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
      console.warn('[WEBHOOK SECURITY] Signature verification failed on Razorpay QR webhook');
      await PaymentRepository.upsertWebhookLog({
        eventId: eventIdHeader,
        eventType: req.body?.event || 'unknown',
        signatureValid: false,
        payload: req.body,
      }).catch(() => {});

      res.status(400).json({ message: 'Invalid webhook signature' });
      return;
    }

    // 2. Webhook Event ID Idempotency Check
    const { isDuplicate } = await PaymentRepository.upsertWebhookLog({
      eventId: eventIdHeader,
      eventType: req.body?.event || 'qr_event',
      signatureValid: true,
      payload: req.body,
    });
    if (isDuplicate) {
      res.status(200).json({ success: true, message: 'Event already processed' });
      return;
    }

    const event = req.body.event;
    const qrEntity = req.body.payload?.qr_code?.entity;
    const paymentEntity = req.body.payload?.payment?.entity;

    if (event !== 'qr_code.credited' && event !== 'payment.captured') {
      await PaymentRepository.updateWebhookResult(eventIdHeader, 'ignored_event');
      res.status(200).json({ success: true, message: 'Event ignored' });
      return;
    }

    const submittedPaymentId = paymentEntity?.id || qrEntity?.payment_id;
    if (!submittedPaymentId) {
      await PaymentRepository.moveToDlq(eventIdHeader, 'MISSING_PAYMENT_ID', req.body);
      await PaymentRepository.updateWebhookResult(eventIdHeader, 'dlq_missing_payment_id');
      res.status(400).json({ message: 'A real Razorpay payment ID is required' });
      return;
    }

    // Reconcile the signed event with the gateway before any local capture.
    const capture = await fetchGatewayCapture({ paymentId: String(submittedPaymentId) }, razorpay);
    const razorpayPaymentId = capture.payment.id;
    const paymentNotes = capture.payment.notes || {};
    const razorpayQrId = qrEntity?.id || paymentNotes.razorpay_qr_id;

    let qrRecord = razorpayQrId
      ? await RazorpayQrRepository.findByRazorpayQrId(String(razorpayQrId))
      : null;
    if (!qrRecord && paymentNotes.booking_id) {
      qrRecord = await RazorpayQrRepository.findActiveByBookingId(String(paymentNotes.booking_id));
    }
    if (!qrRecord) {
      await PaymentRepository.moveToDlq(eventIdHeader, 'UNRECOGNIZED_QR', req.body);
      await PaymentRepository.updateWebhookResult(eventIdHeader, 'dlq_unrecognized_qr');
      res.status(200).json({ success: false, message: 'No matching server-created QR record' });
      return;
    }
    if (razorpayQrId && String(razorpayQrId) !== qrRecord.razorpay_qr_id) {
      res.status(409).json({ message: 'QR payment binding mismatch' });
      return;
    }
    if (paymentNotes.booking_id && String(paymentNotes.booking_id) !== qrRecord.booking_id) {
      res.status(409).json({ message: 'QR payment booking binding mismatch' });
      return;
    }

    const creditedAmountPaise = Number(capture.payment.amount);
    if (!Number.isSafeInteger(creditedAmountPaise) || creditedAmountPaise !== qrRecord.amount_paise) {
      await RazorpayQrRepository.updateQr(qrRecord.id, {
        status: 'MISMATCH',
        auditEntry: {
          status: 'MISMATCH',
          timestamp: new Date().toISOString(),
          note: `Amount mismatch: Credited ${creditedAmountPaise} paise vs Expected ${qrRecord.amount_paise} paise`,
        },
      });
      await PaymentRepository.updateWebhookResult(eventIdHeader, 'amount_mismatch');
      res.status(400).json({ message: 'Amount mismatch reconciliation failure' });
      return;
    }
    if (qrRecord.status === 'PAID' && qrRecord.payment_id && qrRecord.payment_id !== razorpayPaymentId) {
      res.status(409).json({ message: 'QR is already bound to another payment' });
      return;
    }

    const customerId = await resolveQrCustomerId(qrRecord);
    const amount = Money.fromPaise(creditedAmountPaise).toNumber();
    const existingPayment = await PaymentRepository.findByRazorpayPaymentId(razorpayPaymentId);
    if (existingPayment) {
      const bindingMatches =
        existingPayment.booking_id === qrRecord.booking_id &&
        Money.toPaise(Money.from(existingPayment.amount)) === Money.toPaise(Money.from(amount)) &&
        String(existingPayment.currency || 'INR').toUpperCase() === 'INR' &&
        (!capture.payment.order_id || !existingPayment.razorpay_order_id ||
          existingPayment.razorpay_order_id === capture.payment.order_id);
      if (!bindingMatches) {
        res.status(409).json({ message: 'Razorpay payment is already bound to another booking or amount' });
        return;
      }
    }

    // Legacy QR rows could credit the provider user. Repair only within the
    // same server-pinned booking; cross-booking reassignment is forbidden.
    const ownedPayment = existingPayment && existingPayment.user_id !== customerId
      ? await PaymentRepository.reassignQrPaymentCustomer(existingPayment.id, customerId, qrRecord.booking_id)
      : existingPayment;
    if (existingPayment && !ownedPayment) {
      throw new Error('QR payment customer ownership could not be reconciled');
    }

    const payment = await PaymentRepository.upsertPaymentByRazorpayPaymentId({
      razorpayPaymentId,
      razorpayOrderId: capture.payment.order_id || undefined,
      bookingId: qrRecord.booking_id,
      userId: customerId,
      amount,
      currency: 'INR',
      paymentMethod: 'online',
      paymentStatus: 'Captured',
      gatewayResponse: capture,
      note: `Payment verified via webhook ${event}`,
    });

    await PaymentRepository.createOutboxEvent({
      eventId: `payment.completed:${payment.id}`,
      eventType: 'PaymentCompleted',
      payload: {
        paymentId: payment.id,
        bookingId: qrRecord.booking_id,
        userId: customerId,
        amount,
      },
    });

    const alreadyProcessed = qrRecord.status === 'PAID' && qrRecord.payment_id === razorpayPaymentId;
    await RazorpayQrRepository.updateQr(qrRecord.id, {
      status: 'PAID',
      paymentId: razorpayPaymentId,
      auditEntry: {
        status: 'PAID',
        timestamp: new Date().toISOString(),
        note: `Payment verified via webhook event ${event}`,
      },
    });

    try {
      const BOOKING_URL = process.env.BOOKING_SERVICE_URL || 'http://127.0.0.1:5004';
      await axios.post(`${BOOKING_URL}/api/bookings/internal/update-payment-status`, {
        booking_id: qrRecord.booking_id,
        payment_id: payment.id,
        payment_status: 'completed',
        payment_method: 'PROVIDER_UPI',
        razorpay_qr_id: qrRecord.razorpay_qr_id,
      }, {
        headers: { 'x-internal-service-key': process.env.INTERNAL_SERVICE_KEY || '' },
        timeout: 5000,
      });
    } catch (syncErr: any) {
      console.error('[BOOKING SYNC ERROR] Failed syncing booking payment status:', syncErr?.message);
    }

    await PaymentRepository.updateWebhookResult(eventIdHeader, 'success');
    if (!alreadyProcessed) {
      sendNotification(
        customerId,
        'Payment Successful',
        `Your payment of ${Money.fromPaise(creditedAmountPaise).toDisplay()} for booking has been verified.`,
        'payment_alert',
        { booking_id: qrRecord.booking_id }
      ).catch(() => {});
    }

    res.status(200).json({ success: true, message: 'Webhook processed successfully' });
  } catch (error: any) {
    if (error instanceof CaptureVerificationError) {
      res.status(error.statusCode).json({ success: false, code: error.code, message: error.message });
      return;
    }
    if (error instanceof PaymentStateError) {
      res.status(409).json({ success: false, code: 'PAYMENT_BINDING_MISMATCH', message: error.message });
      return;
    }
    console.error('[WEBHOOK ERROR] Webhook handling error:', error);
    res.status(500).json({ message: 'Webhook processing failed' });
  }
};

// 4. Admin Finance QR Reconciliation Table Endpoint
export const getAdminQrReconciliation = async (req: Request, res: Response): Promise<void> => {
  try {
    const { page = 1, limit = 20 } = req.query;

    const pageNum = Number(page);
    const limitNum = Number(limit);

    const { qrs, total } = await RazorpayQrRepository.findAll({
      page: pageNum,
      limit: limitNum,
    });

    sendSuccess(res, 200, 'Admin Razorpay QR reconciliation retrieved', {
      records: qrs.map((r) => ({
        ...r,
        display_amount_rupees: (r.amount_paise / 100).toFixed(2),
        reconciliation_status: r.status === 'PAID' ? 'MATCHED' : r.status === 'MISMATCH' ? 'MISMATCH' : r.status,
      })),
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        pages: Math.ceil(total / limitNum),
      },
    });
  } catch (error: any) {
    res.status(500).json({ message: 'Failed fetching reconciliation records', error: error?.message });
  }
};

function sendSuccess(res: Response, status: number, message: string, data: any) {
  res.status(status).json({ success: true, message, data });
}

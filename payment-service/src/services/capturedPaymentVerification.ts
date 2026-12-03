import crypto from 'crypto';
import { Money } from '@bharatclap/shared';

export interface GatewayOrder {
  id: string;
  status?: string;
  amount?: number | string;
  amount_paid?: number | string;
  currency?: string;
  receipt?: string;
}

export interface GatewayPayment {
  id: string;
  order_id?: string | null;
  status?: string;
  amount?: number | string;
  amount_refunded?: number | string;
  currency?: string;
  notes?: Record<string, unknown>;
}

export interface CaptureGateway {
  orders: { fetch(orderId: string): Promise<GatewayOrder> };
  payments: { fetch(paymentId: string): Promise<GatewayPayment> };
}

export interface GatewayCapture {
  order: GatewayOrder | null;
  payment: GatewayPayment;
}

export class CaptureVerificationError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode: number = 409
  ) {
    super(message);
    this.name = 'CaptureVerificationError';
  }
}

const fail = (code: string, message: string, statusCode = 409): never => {
  throw new CaptureVerificationError(code, message, statusCode);
};

const assertRealGatewayId = (kind: 'order' | 'payment', value: unknown): string => {
  if (typeof value !== 'string') {
    fail('INVALID_GATEWAY_ID', `A real Razorpay ${kind} ID is required`, 400);
  }
  const id = value as string;
  const pattern = kind === 'order' ? /^order_[A-Za-z0-9_]{1,128}$/ : /^pay_[A-Za-z0-9_]{1,128}$/;
  if (id.length > 160 || id !== id.trim() || !pattern.test(id) || id.toLowerCase().includes('mock')) {
    fail('INVALID_GATEWAY_ID', `A real Razorpay ${kind} ID is required`, 400);
  }
  return id;
};

const integerAmount = (value: unknown, label: string): number => {
  if (typeof value !== 'number' && typeof value !== 'string') {
    fail('INVALID_GATEWAY_AMOUNT', `${label} is not a valid paise amount`);
  }
  if (typeof value === 'string' && !/^\d+$/.test(value)) {
    fail('INVALID_GATEWAY_AMOUNT', `${label} is not a valid paise amount`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    fail('INVALID_GATEWAY_AMOUNT', `${label} is not a valid paise amount`);
  }
  return parsed;
};

export const assertCheckoutSignature = (
  orderId: string,
  paymentId: string,
  signature: unknown,
  secret: string
): void => {
  const expected = crypto.createHmac('sha256', secret).update(`${orderId}|${paymentId}`).digest('hex');
  const expectedBuffer = Buffer.from(expected, 'utf8');
  const submittedBuffer = Buffer.from(String(signature || ''), 'utf8');
  if (
    expectedBuffer.length !== submittedBuffer.length ||
    !crypto.timingSafeEqual(expectedBuffer, submittedBuffer)
  ) {
    fail('INVALID_CHECKOUT_SIGNATURE', 'Payment verification failed: invalid signature', 400);
  }
};

export const fetchGatewayCapture = async (
  input: { orderId?: string; paymentId: string },
  gateway: CaptureGateway
): Promise<GatewayCapture> => {
  const paymentId = assertRealGatewayId('payment', input.paymentId);
  const orderId = input.orderId ? assertRealGatewayId('order', input.orderId) : null;

  const [payment, order] = await Promise.all([
    gateway.payments.fetch(paymentId),
    orderId ? gateway.orders.fetch(orderId) : Promise.resolve(null),
  ]);

  if (!payment || payment.id !== paymentId) {
    fail('GATEWAY_PAYMENT_NOT_FOUND', 'Payment verification failed: Razorpay payment not found', 400);
  }
  if (payment.status !== 'captured') {
    fail('PAYMENT_NOT_CAPTURED', 'Payment verification failed: payment not captured in gateway');
  }
  if (payment.currency !== 'INR') {
    fail('INVALID_PAYMENT_CURRENCY', 'Payment verification failed: invalid payment currency', 400);
  }
  integerAmount(payment.amount, 'Razorpay payment amount');
  if (payment.amount_refunded != null && integerAmount(payment.amount_refunded, 'Razorpay refunded amount') !== 0) {
    fail('PAYMENT_ALREADY_REFUNDED', 'Payment verification failed: payment has been refunded');
  }

  if (orderId) {
    if (!order || order.id !== orderId) {
      throw new CaptureVerificationError('GATEWAY_ORDER_NOT_FOUND', 'Payment verification failed: Razorpay order not found', 400);
    }
    const authoritativeOrder = order;
    if (authoritativeOrder.currency !== 'INR') {
      fail('INVALID_ORDER_CURRENCY', 'Payment verification failed: invalid order currency', 400);
    }
    if (authoritativeOrder.status !== 'paid') {
      fail('ORDER_NOT_PAID', 'Payment verification failed: Razorpay order is not paid');
    }
    if (payment.order_id !== orderId) {
      fail('PAYMENT_ORDER_MISMATCH', 'Payment verification failed: payment does not belong to the submitted order');
    }
    const orderAmount = integerAmount(authoritativeOrder.amount, 'Razorpay order amount');
    const paymentAmount = integerAmount(payment.amount, 'Razorpay payment amount');
    if (orderAmount !== paymentAmount) {
      fail('ORDER_PAYMENT_AMOUNT_MISMATCH', 'Payment verification failed: order and payment amounts do not match');
    }
    if (authoritativeOrder.amount_paid != null && integerAmount(authoritativeOrder.amount_paid, 'Razorpay paid amount') !== orderAmount) {
      fail('ORDER_NOT_FULLY_PAID', 'Payment verification failed: Razorpay order is not fully paid');
    }
  }

  return { order, payment };
};

export const assertCaptureReceipt = (
  capture: GatewayCapture,
  expectedBookingId: string | string[]
): void => {
  const aliases = (Array.isArray(expectedBookingId) ? expectedBookingId : [expectedBookingId])
    .map((value) => String(value || '').trim())
    .filter(Boolean);
  const receipt = capture.order?.receipt;
  if (!capture.order || typeof receipt !== 'string' || !aliases.some((alias) => receipt === `bk_${alias}`)) {
    fail('BOOKING_RECEIPT_MISMATCH', 'Payment verification failed: booking receipt mismatch', 400);
  }
};

export const assertCaptureAmount = (
  capture: GatewayCapture,
  expectedAmountRupees: unknown,
  expectedBookingId?: string | string[]
): { amount: number; amountPaise: number } => {
  const expectedMoney = (() => {
    try {
      return Money.from(expectedAmountRupees as string | number);
    } catch {
      return fail('INVALID_BOOKING_AMOUNT', 'Authoritative booking amount is invalid', 400);
    }
  })();
  if (!expectedMoney.isPositive()) {
    fail('INVALID_BOOKING_AMOUNT', 'Authoritative booking amount is invalid', 400);
  }
  const expectedPaise = Money.toPaise(expectedMoney);
  const capturedPaise = integerAmount(capture.payment.amount, 'Razorpay payment amount');
  if (capturedPaise !== expectedPaise) {
    fail('PAYMENT_AMOUNT_MISMATCH', 'Payment verification failed: payment amount does not match booking total', 400);
  }
  if (capture.order && integerAmount(capture.order.amount, 'Razorpay order amount') !== expectedPaise) {
    fail('ORDER_AMOUNT_MISMATCH', 'Payment verification failed: order amount does not match booking total', 400);
  }
  if (expectedBookingId !== undefined) {
    assertCaptureReceipt(capture, expectedBookingId);
  }
  return { amount: Money.fromPaise(capturedPaise).toNumber(), amountPaise: capturedPaise };
};

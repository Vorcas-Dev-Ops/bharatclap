import crypto from 'crypto';
import Razorpay from 'razorpay';
import { Money } from '@bharatclap/shared';

export interface RazorpayCredentials {
  keyId: string;
  keySecret: string;
}

export interface ProviderPaymentOrder {
  id: string;
  providerId: string;
  razorpayOrderId: string;
  amount: string | number;
  currency?: string;
}

export interface CapturedProviderPayment {
  orderId: string;
  paymentId: string;
  amount: Money;
  amountPaise: number;
  order: any;
  payment: any;
}

interface RazorpayGateway {
  orders: { fetch(orderId: string): Promise<any> };
  payments: { fetch(paymentId: string): Promise<any> };
}

const PLACEHOLDER_CREDENTIALS = new Set([
  '',
  'rzp_test_mock',
  'rzp_test_dummykeyid12345',
  'dummysecret12345',
]);

export class ProviderPaymentVerificationError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly code: string
  ) {
    super(message);
    this.name = 'ProviderPaymentVerificationError';
  }
}

export function getRazorpayCredentials(env: NodeJS.ProcessEnv = process.env): RazorpayCredentials {
  const keyId = String(env.RAZORPAY_KEY_ID || '').trim();
  const keySecret = String(env.RAZORPAY_KEY_SECRET || '').trim();

  if (
    PLACEHOLDER_CREDENTIALS.has(keyId.toLowerCase()) ||
    PLACEHOLDER_CREDENTIALS.has(keySecret.toLowerCase())
  ) {
    throw new ProviderPaymentVerificationError(
      'Razorpay credentials are not configured',
      500,
      'PAYMENT_VERIFICATION_MISCONFIGURED'
    );
  }

  return { keyId, keySecret };
}

export function createRazorpayClient(credentials: RazorpayCredentials = getRazorpayCredentials()) {
  return new Razorpay({
    key_id: credentials.keyId,
    key_secret: credentials.keySecret,
  });
}

export function assertHmacSignature(secret: string, payload: string | Buffer, signature: unknown): void {
  if (typeof signature !== 'string' || !signature) {
    throw new ProviderPaymentVerificationError(
      'Missing payment signature',
      400,
      'INVALID_PAYMENT_SIGNATURE'
    );
  }

  const expected = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  const expectedBuffer = Buffer.from(expected, 'utf8');
  const submittedBuffer = Buffer.from(signature, 'utf8');

  if (
    expectedBuffer.length !== submittedBuffer.length ||
    !crypto.timingSafeEqual(expectedBuffer, submittedBuffer)
  ) {
    throw new ProviderPaymentVerificationError(
      'Invalid payment signature',
      400,
      'INVALID_PAYMENT_SIGNATURE'
    );
  }
}

function assertRealPaymentIds(orderId: string, paymentId: string): void {
  if (
    !orderId ||
    !paymentId ||
    orderId.startsWith('order_mock_') ||
    paymentId.startsWith('pay_mock_')
  ) {
    throw new ProviderPaymentVerificationError(
      'Mock payment identifiers are not accepted',
      400,
      'MOCK_PAYMENT_REJECTED'
    );
  }
}

function expectedAmountPaise(expected: ProviderPaymentOrder): number {
  const currency = String(expected.currency || 'INR').toUpperCase();
  if (currency !== 'INR') {
    throw new ProviderPaymentVerificationError(
      'Only INR provider payments are supported',
      400,
      'PAYMENT_CURRENCY_MISMATCH'
    );
  }

  let amount: Money;
  try {
    amount = Money.from(expected.amount).round();
  } catch {
    throw new ProviderPaymentVerificationError(
      'Stored order amount is invalid',
      400,
      'PAYMENT_AMOUNT_MISMATCH'
    );
  }

  if (!amount.isPositive()) {
    throw new ProviderPaymentVerificationError(
      'Stored order amount must be positive',
      400,
      'PAYMENT_AMOUNT_MISMATCH'
    );
  }

  const paise = Money.toPaise(amount);
  if (!Number.isSafeInteger(paise) || paise <= 0) {
    throw new ProviderPaymentVerificationError(
      'Stored order amount is invalid',
      400,
      'PAYMENT_AMOUNT_MISMATCH'
    );
  }

  return paise;
}

export function assertCapturedPaymentMatchesOrder(
  submittedOrderId: string,
  submittedPaymentId: string,
  expected: ProviderPaymentOrder,
  gatewayOrder: any,
  gatewayPayment: any
): CapturedProviderPayment {
  assertRealPaymentIds(submittedOrderId, submittedPaymentId);

  if (!expected.razorpayOrderId || submittedOrderId !== expected.razorpayOrderId) {
    throw new ProviderPaymentVerificationError(
      'Payment does not belong to the stored provider order',
      400,
      'PAYMENT_PROVIDER_ORDER_MISMATCH'
    );
  }

  if (!gatewayOrder || String(gatewayOrder.id || '') !== submittedOrderId) {
    throw new ProviderPaymentVerificationError(
      'Razorpay order could not be verified',
      400,
      'PAYMENT_ORDER_MISMATCH'
    );
  }

  if (!gatewayPayment || String(gatewayPayment.id || '') !== submittedPaymentId) {
    throw new ProviderPaymentVerificationError(
      'Razorpay payment could not be verified',
      400,
      'PAYMENT_ORDER_MISMATCH'
    );
  }

  if (String(gatewayPayment.order_id || '') !== submittedOrderId) {
    throw new ProviderPaymentVerificationError(
      'Razorpay payment does not belong to this order',
      400,
      'PAYMENT_ORDER_MISMATCH'
    );
  }

  if (gatewayPayment.status !== 'captured') {
    throw new ProviderPaymentVerificationError(
      'Payment has not been captured',
      400,
      'PAYMENT_NOT_CAPTURED'
    );
  }

  if (
    String(gatewayOrder.currency || '').toUpperCase() !== 'INR' ||
    String(gatewayPayment.currency || '').toUpperCase() !== 'INR' ||
    String(expected.currency || 'INR').toUpperCase() !== 'INR'
  ) {
    throw new ProviderPaymentVerificationError(
      'Payment currency does not match the provider order',
      400,
      'PAYMENT_CURRENCY_MISMATCH'
    );
  }

  const storedPaise = expectedAmountPaise(expected);
  const orderPaise = Number(gatewayOrder.amount);
  const paymentPaise = Number(gatewayPayment.amount);
  const refundedPaise = Number(gatewayPayment.amount_refunded || 0);

  if (
    !Number.isSafeInteger(orderPaise) ||
    !Number.isSafeInteger(paymentPaise) ||
    orderPaise !== storedPaise ||
    paymentPaise !== storedPaise ||
    (gatewayOrder.amount_paid !== undefined && Number(gatewayOrder.amount_paid) !== storedPaise) ||
    !Number.isSafeInteger(refundedPaise) ||
    refundedPaise !== 0
  ) {
    throw new ProviderPaymentVerificationError(
      'Captured payment amount does not match the provider order',
      400,
      'PAYMENT_AMOUNT_MISMATCH'
    );
  }

  return {
    orderId: submittedOrderId,
    paymentId: submittedPaymentId,
    amount: Money.fromPaise(paymentPaise),
    amountPaise: paymentPaise,
    order: gatewayOrder,
    payment: gatewayPayment,
  };
}

export async function fetchAndValidateCapturedPayment(
  submittedOrderId: string,
  submittedPaymentId: string,
  expected: ProviderPaymentOrder,
  gateway: RazorpayGateway = createRazorpayClient()
): Promise<CapturedProviderPayment> {
  assertRealPaymentIds(submittedOrderId, submittedPaymentId);

  let gatewayOrder: any;
  let gatewayPayment: any;
  try {
    [gatewayOrder, gatewayPayment] = await Promise.all([
      gateway.orders.fetch(submittedOrderId),
      gateway.payments.fetch(submittedPaymentId),
    ]);
  } catch {
    throw new ProviderPaymentVerificationError(
      'Razorpay payment could not be verified at this time',
      502,
      'PAYMENT_GATEWAY_UNAVAILABLE'
    );
  }

  return assertCapturedPaymentMatchesOrder(
    submittedOrderId,
    submittedPaymentId,
    expected,
    gatewayOrder,
    gatewayPayment
  );
}

export async function verifyCheckoutPayment(
  input: {
    orderId: string;
    paymentId: string;
    signature: string;
  },
  expected: ProviderPaymentOrder,
  gateway: RazorpayGateway = createRazorpayClient()
): Promise<CapturedProviderPayment> {
  const { keySecret } = getRazorpayCredentials();
  assertRealPaymentIds(input.orderId, input.paymentId);
  assertHmacSignature(keySecret, `${input.orderId}|${input.paymentId}`, input.signature);

  return fetchAndValidateCapturedPayment(input.orderId, input.paymentId, expected, gateway);
}

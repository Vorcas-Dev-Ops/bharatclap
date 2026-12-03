import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import {
  assertCapturedPaymentMatchesOrder,
  assertHmacSignature,
  fetchAndValidateCapturedPayment,
  getRazorpayCredentials,
  ProviderPaymentVerificationError,
} from '../src/services/providerPaymentVerification';

const expected = {
  id: 'db-order-1',
  providerId: 'provider-1',
  razorpayOrderId: 'order_real_1',
  amount: '500.00',
  currency: 'INR',
};

const capturedOrder = {
  id: 'order_real_1',
  amount: 50000,
  amount_paid: 50000,
  currency: 'INR',
  status: 'paid',
};

const capturedPayment = {
  id: 'pay_real_1',
  order_id: 'order_real_1',
  amount: 50000,
  amount_refunded: 0,
  currency: 'INR',
  status: 'captured',
};

function expectPaymentError(fn: () => unknown, code: string): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof ProviderPaymentVerificationError);
    assert.equal(error.code, code);
    return true;
  });
}

test('captured payment matching the stored order is accepted', () => {
  const result = assertCapturedPaymentMatchesOrder(
    'order_real_1',
    'pay_real_1',
    expected,
    capturedOrder,
    capturedPayment
  );

  assert.equal(result.amount.toPg(), '500.00');
  assert.equal(result.amountPaise, 50000);
});

test('authorized but uncaptured payment is rejected', () => {
  expectPaymentError(
    () => assertCapturedPaymentMatchesOrder(
      'order_real_1',
      'pay_real_1',
      expected,
      capturedOrder,
      { ...capturedPayment, status: 'authorized' }
    ),
    'PAYMENT_NOT_CAPTURED'
  );
});

test('payment for another Razorpay order is rejected', () => {
  expectPaymentError(
    () => assertCapturedPaymentMatchesOrder(
      'order_real_1',
      'pay_real_1',
      expected,
      capturedOrder,
      { ...capturedPayment, order_id: 'order_other' }
    ),
    'PAYMENT_ORDER_MISMATCH'
  );
});

test('submitted order must match the server-stored Razorpay order', () => {
  expectPaymentError(
    () => assertCapturedPaymentMatchesOrder(
      'order_other',
      'pay_real_1',
      expected,
      { ...capturedOrder, id: 'order_other' },
      { ...capturedPayment, order_id: 'order_other' }
    ),
    'PAYMENT_PROVIDER_ORDER_MISMATCH'
  );
});

test('captured amount must equal the server-created order amount', () => {
  expectPaymentError(
    () => assertCapturedPaymentMatchesOrder(
      'order_real_1',
      'pay_real_1',
      expected,
      capturedOrder,
      { ...capturedPayment, amount: 49999 }
    ),
    'PAYMENT_AMOUNT_MISMATCH'
  );
});

test('partially refunded capture is not eligible for a new credit', () => {
  expectPaymentError(
    () => assertCapturedPaymentMatchesOrder(
      'order_real_1',
      'pay_real_1',
      expected,
      capturedOrder,
      { ...capturedPayment, amount_refunded: 1 }
    ),
    'PAYMENT_AMOUNT_MISMATCH'
  );
});

test('non-INR payment is rejected', () => {
  expectPaymentError(
    () => assertCapturedPaymentMatchesOrder(
      'order_real_1',
      'pay_real_1',
      expected,
      capturedOrder,
      { ...capturedPayment, currency: 'USD' }
    ),
    'PAYMENT_CURRENCY_MISMATCH'
  );
});

test('mock order identifiers are rejected', () => {
  expectPaymentError(
    () => assertCapturedPaymentMatchesOrder(
      'order_mock_1',
      'pay_real_1',
      { ...expected, razorpayOrderId: 'order_mock_1' },
      { ...capturedOrder, id: 'order_mock_1' },
      { ...capturedPayment, order_id: 'order_mock_1' }
    ),
    'MOCK_PAYMENT_REJECTED'
  );
});

test('missing and dummy Razorpay credentials fail closed', () => {
  assert.throws(
    () => getRazorpayCredentials({}),
    (error: unknown) => error instanceof ProviderPaymentVerificationError && error.statusCode === 500
  );
  assert.throws(
    () => getRazorpayCredentials({
      RAZORPAY_KEY_ID: 'rzp_test_dummykeyid12345',
      RAZORPAY_KEY_SECRET: 'dummysecret12345',
    }),
    (error: unknown) => error instanceof ProviderPaymentVerificationError && error.statusCode === 500
  );
});

test('HMAC comparison accepts the exact signature and rejects a modified payload', () => {
  const secret = 'real-test-secret';
  const payload = 'order_real_1|pay_real_1';
  const signature = crypto.createHmac('sha256', secret).update(payload).digest('hex');

  assert.doesNotThrow(() => assertHmacSignature(secret, payload, signature));
  expectPaymentError(() => assertHmacSignature(secret, `${payload}x`, signature), 'INVALID_PAYMENT_SIGNATURE');
});

test('gateway objects are fetched and validated before a payment is accepted', async () => {
  const calls: string[] = [];
  const result = await fetchAndValidateCapturedPayment(
    'order_real_1',
    'pay_real_1',
    expected,
    {
      orders: {
        async fetch(id: string) {
          calls.push(`order:${id}`);
          return capturedOrder;
        },
      },
      payments: {
        async fetch(id: string) {
          calls.push(`payment:${id}`);
          return capturedPayment;
        },
      },
    }
  );

  assert.deepEqual(calls.sort(), ['order:order_real_1', 'payment:pay_real_1']);
  assert.equal(result.paymentId, 'pay_real_1');
});

test('gateway outages do not turn into successful verification', async () => {
  await assert.rejects(
    fetchAndValidateCapturedPayment('order_real_1', 'pay_real_1', expected, {
      orders: { async fetch() { throw new Error('network'); } },
      payments: { async fetch() { throw new Error('network'); } },
    }),
    (error: unknown) => error instanceof ProviderPaymentVerificationError && error.statusCode === 502
  );
});

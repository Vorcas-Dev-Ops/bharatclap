import {
  CaptureVerificationError,
  assertCaptureAmount,
  assertCaptureReceipt,
  fetchGatewayCapture,
} from '../src/services/capturedPaymentVerification';

const gateway = (payment: any, order: any = null) => ({
  payments: { fetch: jest.fn(async () => payment) },
  orders: { fetch: jest.fn(async () => order) },
});

const capturedPayment = (overrides: any = {}) => ({
  id: 'pay_real_123',
  order_id: 'order_real_123',
  status: 'captured',
  amount: 25000,
  amount_refunded: 0,
  currency: 'INR',
  ...overrides,
});

const paidOrder = (overrides: any = {}) => ({
  id: 'order_real_123',
  status: 'paid',
  amount: 25000,
  amount_paid: 25000,
  currency: 'INR',
  receipt: 'bk_booking-1',
  ...overrides,
});

describe('captured payment verification', () => {
  it('accepts real Razorpay pay_ and order_ identifiers', async () => {
    const capture = await fetchGatewayCapture(
      { paymentId: 'pay_real_123', orderId: 'order_real_123' },
      gateway(capturedPayment(), paidOrder())
    );
    expect(capture.payment.id).toBe('pay_real_123');
    expect(assertCaptureAmount(capture, 250, 'booking-1').amountPaise).toBe(25000);
  });

  it('rejects invented or malformed payment identifiers', async () => {
    await expect(fetchGatewayCapture(
      { paymentId: 'payment_fabricated_123' },
      gateway(capturedPayment())
    )).rejects.toMatchObject({ code: 'INVALID_GATEWAY_ID' });

    for (const paymentId of ['pay_real 123', 'pay_mock_123', `pay_${'a'.repeat(200)}`, true]) {
      await expect(fetchGatewayCapture(
        { paymentId: paymentId as any },
        gateway(capturedPayment())
      )).rejects.toMatchObject({ code: 'INVALID_GATEWAY_ID' });
    }
  });

  it('never promotes authorized money to captured', async () => {
    await expect(fetchGatewayCapture(
      { paymentId: 'pay_real_123', orderId: 'order_real_123' },
      gateway(capturedPayment({ status: 'authorized' }), paidOrder())
    )).rejects.toMatchObject({ code: 'PAYMENT_NOT_CAPTURED' });
  });

  it('rejects a payment belonging to another order', async () => {
    await expect(fetchGatewayCapture(
      { paymentId: 'pay_real_123', orderId: 'order_real_123' },
      gateway(capturedPayment({ order_id: 'order_other_123' }), paidOrder())
    )).rejects.toMatchObject({ code: 'PAYMENT_ORDER_MISMATCH' });
  });

  it('rejects partial order payment and refunded money', async () => {
    await expect(fetchGatewayCapture(
      { paymentId: 'pay_real_123', orderId: 'order_real_123' },
      gateway(capturedPayment(), paidOrder({ amount_paid: 10000 }))
    )).rejects.toBeInstanceOf(CaptureVerificationError);

    await expect(fetchGatewayCapture(
      { paymentId: 'pay_real_123', orderId: 'order_real_123' },
      gateway(capturedPayment({ amount_refunded: 1 }), paidOrder())
    )).rejects.toMatchObject({ code: 'PAYMENT_ALREADY_REFUNDED' });
  });

  it('rejects invalid gateway amounts and unpaid orders', async () => {
    await expect(fetchGatewayCapture(
      { paymentId: 'pay_real_123', orderId: 'order_real_123' },
      gateway(capturedPayment({ amount: true }), paidOrder())
    )).rejects.toMatchObject({ code: 'INVALID_GATEWAY_AMOUNT' });

    await expect(fetchGatewayCapture(
      { paymentId: 'pay_real_123', orderId: 'order_real_123' },
      gateway(capturedPayment(), paidOrder({ status: undefined }))
    )).rejects.toMatchObject({ code: 'ORDER_NOT_PAID' });
  });

  it('requires exact booking amount and receipt binding', async () => {
    const capture = await fetchGatewayCapture(
      { paymentId: 'pay_real_123', orderId: 'order_real_123' },
      gateway(capturedPayment(), paidOrder())
    );
    expect(() => assertCaptureAmount(capture, 249, 'booking-1')).toThrow();
    expect(() => assertCaptureAmount(capture, 250, 'booking-2')).toThrow();
    expect(() => assertCaptureAmount(capture, 250, ['canonical-1', 'booking-1'])).not.toThrow();
    expect(() => assertCaptureReceipt(capture, ['canonical-1', 'booking-1'])).not.toThrow();
    expect(() => assertCaptureReceipt(capture, 'booking-2')).toThrow();
    expect(() => assertCaptureAmount(
      { ...capture, order: { ...capture.order!, receipt: undefined } },
      250,
      'booking-1'
    )).toThrow();
    expect(() => assertCaptureAmount(capture, 'not-money', 'booking-1')).toThrow();
  });
});

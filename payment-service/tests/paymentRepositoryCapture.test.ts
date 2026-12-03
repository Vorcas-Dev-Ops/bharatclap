const mockQuery = jest.fn();

jest.mock('../src/config/db', () => ({
  getDb: () => ({ query: mockQuery }),
}));

import { PaymentRepository, PaymentStateError } from '../src/repositories/paymentRepository';

const row = (overrides: Record<string, unknown> = {}) => ({
  id: 'payment-1',
  booking_id: 'booking-1',
  user_id: 'user-1',
  amount: '250.00',
  currency: 'INR',
  payment_method: 'online',
  payment_status: 'Created',
  razorpay_order_id: 'order_real_123',
  razorpay_payment_id: null,
  razorpay_signature: null,
  transaction_id: null,
  correlation_id: null,
  refund_metadata: null,
  status_history: [],
  version: 1,
  created_at: new Date('2026-01-01T00:00:00.000Z'),
  updated_at: new Date('2026-01-01T00:00:00.000Z'),
  ...overrides,
});

const captureInput = (overrides: Record<string, unknown> = {}) => ({
  razorpayPaymentId: 'pay_real_123',
  razorpayOrderId: 'order_real_123',
  razorpaySignature: 'signature',
  bookingId: 'booking-1',
  userId: 'user-1',
  amount: 250,
  currency: 'INR',
  paymentMethod: 'online',
  gatewayResponse: { id: 'pay_real_123' },
  ...overrides,
});

const mockSuccessfulCapture = (stored = row()) => {
  mockQuery.mockImplementation(async (sql: string, params: any[] = []) => {
    if (sql.includes('WHERE razorpay_payment_id = $1')) return { rows: [] };
    if (sql.includes('WHERE razorpay_order_id = $1')) return { rows: [stored] };
    if (sql.includes('SELECT id FROM booking.bookings')) return { rows: [{ id: params[0] }] };
    if (sql.includes('SELECT id FROM auth.users')) return { rows: [{ id: params[0] }] };
    if (sql.includes('UPDATE payment.payments')) {
      return { rows: [row({ ...stored, payment_status: 'Captured', razorpay_payment_id: 'pay_real_123' })] };
    }
    throw new Error(`Unexpected SQL: ${sql}`);
  });
};

beforeEach(() => {
  mockQuery.mockReset();
});

describe('PaymentRepository.capturePaymentForOrder', () => {
  it('captures the server-created order row without creating a duplicate payment', async () => {
    mockSuccessfulCapture();

    const payment = await PaymentRepository.capturePaymentForOrder(captureInput());

    expect(payment.payment_status).toBe('Captured');
    expect(payment.razorpay_payment_id).toBe('pay_real_123');
    expect(mockQuery.mock.calls.some(([sql]) => sql.includes('INSERT INTO payment.payments'))).toBe(false);
    expect(mockQuery.mock.calls.some(([sql]) => sql.includes('FOR UPDATE'))).toBe(true);
  });

  it('rejects an order that was not created by the server', async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('WHERE razorpay_payment_id = $1')) return { rows: [] };
      if (sql.includes('WHERE razorpay_order_id = $1')) return { rows: [] };
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    await expect(PaymentRepository.capturePaymentForOrder(captureInput())).rejects.toBeInstanceOf(PaymentStateError);
  });

  it.each([
    ['booking', { bookingId: 'booking-2' }],
    ['user', { userId: 'user-2' }],
    ['amount', { amount: 249 }],
    ['order', { razorpayOrderId: 'order_other_123' }],
  ])('rejects a mismatched %s binding', async (_label, overrides) => {
    mockSuccessfulCapture();

    await expect(
      PaymentRepository.capturePaymentForOrder(captureInput(overrides))
    ).rejects.toThrow('server-created order binding');
  });

  it('rejects binding a different gateway payment to an already captured order', async () => {
    mockSuccessfulCapture(row({ payment_status: 'Captured', razorpay_payment_id: 'pay_other_123' }));

    await expect(
      PaymentRepository.capturePaymentForOrder(captureInput())
    ).rejects.toThrow('server-created order binding');
  });

  it('is idempotent when the same gateway payment is verified again', async () => {
    const stored = row({ payment_status: 'Captured', razorpay_payment_id: 'pay_real_123' });
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('WHERE razorpay_payment_id = $1')) return { rows: [stored] };
      if (sql.includes('WHERE id = $1 FOR UPDATE')) return { rows: [stored] };
      if (sql.includes('SELECT id FROM booking.bookings')) return { rows: [{ id: 'booking-1' }] };
      if (sql.includes('SELECT id FROM auth.users')) return { rows: [{ id: 'user-1' }] };
      if (sql.includes('UPDATE payment.payments')) return { rows: [stored] };
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    const payment = await PaymentRepository.capturePaymentForOrder(captureInput());

    expect(payment.id).toBe('payment-1');
    expect(payment.payment_status).toBe('Captured');
  });
});

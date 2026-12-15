import crypto from 'crypto';

const mockGetBookingsBatch = jest.fn();
const mockSendNotification = jest.fn(async () => undefined);
const mockFindByRazorpayPaymentId = jest.fn();
const mockFindByRazorpayOrderId = jest.fn();
const mockCapturePaymentForOrder = jest.fn();
const mockCreatePayment = jest.fn();
const mockCreateOutboxEvent = jest.fn(async (..._args: any[]) => undefined);
const mockUpdatePaymentStatus = jest.fn();
const mockFindById = jest.fn();
const mockFindByBookingId = jest.fn();
const mockFindByTransactionId = jest.fn();
const mockFetchPayment = jest.fn();
const mockFetchOrder = jest.fn();

// The shared barrel stays real apart from the two members this suite controls:
// `Money` (deterministic paise arithmetic) and `postPaymentCaptured` (it
// writes ledger rows). Listing the barrel's members by hand is what let a
// controller import break its suite, so the real module is spread in here.
jest.mock('@bharatclap/shared', () => {
  const actual = jest.requireActual('@bharatclap/shared');
  const build = (value: any) => {
    const num = Number(value);
    return {
      value: num,
      isPositive: () => num > 0,
      toPg: () => num.toFixed(2),
      toNumber: () => num,
      toDisplay: () => `₹${num.toFixed(2)}`,
    };
  };
  return {
    __esModule: true,
    ...actual,
    Money: {
      from: (value: any) => build(value),
      fromPaise: (value: any) => build(Number(value) / 100),
      toPaise: (value: any) =>
        Math.round(Number(typeof value === 'object' && value !== null ? value.value : value) * 100),
    },
    postPaymentCaptured: jest.fn(async () => ({ posted: true })),
  };
});

jest.mock('../src/utils/internalApi', () => ({
  getBookingsBatch: (...args: any[]) => mockGetBookingsBatch(...args),
  getCatalogBatch: jest.fn(async () => ({ subservices: [], services: [], categories: [] })),
  getUserCartInternal: jest.fn(async () => null),
  getUsersBatch: jest.fn(async () => []),
  getProvidersBatch: jest.fn(async () => []),
  getAddressesBatch: jest.fn(async () => []),
  sendNotification: mockSendNotification,
}));

jest.mock('../src/repositories/paymentRepository', () => ({
  PaymentRepository: {
    findByRazorpayPaymentId: (...args: any[]) => mockFindByRazorpayPaymentId(...args),
    findByRazorpayOrderId: (...args: any[]) => mockFindByRazorpayOrderId(...args),
    capturePaymentForOrder: (...args: any[]) => mockCapturePaymentForOrder(...args),
    createPayment: (...args: any[]) => mockCreatePayment(...args),
    createOutboxEvent: (...args: any[]) => mockCreateOutboxEvent(...args),
    updatePaymentStatus: (...args: any[]) => mockUpdatePaymentStatus(...args),
    findById: (...args: any[]) => mockFindById(...args),
    findByBookingId: (...args: any[]) => mockFindByBookingId(...args),
    findByTransactionId: (...args: any[]) => mockFindByTransactionId(...args),
    findPendingOrder: jest.fn(async () => null),
    findExistingPaid: jest.fn(async () => null),
  },
  isPaymentCaptured: (status: any) =>
    ['captured', 'completed', 'paid', 'successful'].includes(String(status || '').trim().toLowerCase()),
  PaymentStateError: class PaymentStateError extends Error {},
}));

jest.mock('../src/config/razorpay', () => ({
  __esModule: true,
  default: {
    orders: { fetch: (...args: any[]) => mockFetchOrder(...args) },
    payments: { fetch: (...args: any[]) => mockFetchPayment(...args) },
  },
}));

jest.mock('../src/config/db', () => ({
  getDb: () => ({
    query: jest.fn(async () => ({ rows: [], rowCount: 0 })),
    connect: jest.fn(async () => ({
      query: jest.fn(async () => ({ rows: [], rowCount: 0 })),
      release: jest.fn(),
    })),
  }),
}));

jest.mock('axios', () => ({
  __esModule: true,
  default: { post: jest.fn(async () => ({ data: {} })) },
}));

import {
  getPaymentForVerification,
  processPayment,
  verifyRazorpayPayment,
} from '../src/controllers/paymentController';

const SECRET = 'razorpay_test_secret';
const ORDER_ID = 'order_real_1';
const PAYMENT_ID = 'pay_real_1';

const response = () => {
  const res: any = {
    statusCode: 0,
    payload: null,
    status(code: number) { this.statusCode = code; return this; },
    json(data: any) { this.payload = data; return this; },
  };
  return res;
};

const signature = () =>
  crypto.createHmac('sha256', SECRET).update(`${ORDER_ID}|${PAYMENT_ID}`).digest('hex');

const booking = (overrides: any = {}) => ({
  _id: 'booking-uuid',
  id: 'booking-uuid',
  booking_id: 'BK-1',
  user_id: 'user-1',
  payable_amount: 250,
  ...overrides,
});

const serverOrder = (overrides: any = {}) => ({
  id: 'payment-1',
  booking_id: 'booking-uuid',
  user_id: 'user-1',
  amount: 250,
  currency: 'INR',
  payment_status: 'Created',
  razorpay_order_id: ORDER_ID,
  razorpay_payment_id: null,
  ...overrides,
});

const gatewayOrder = (overrides: any = {}) => ({
  id: ORDER_ID,
  status: 'paid',
  amount: 25000,
  amount_paid: 25000,
  currency: 'INR',
  receipt: 'bk_booking-1',
  ...overrides,
});

const gatewayPayment = (overrides: any = {}) => ({
  id: PAYMENT_ID,
  order_id: ORDER_ID,
  status: 'captured',
  amount: 25000,
  amount_refunded: 0,
  currency: 'INR',
  ...overrides,
});

const verifyRequest = (overrides: any = {}) => ({
  body: {
    razorpay_order_id: ORDER_ID,
    razorpay_payment_id: PAYMENT_ID,
    razorpay_signature: signature(),
    booking_id: 'booking-1',
    correlation_id: 'corr-1',
    ...overrides,
  },
  user: { _id: 'user-1' },
  ...overrides,
});

beforeEach(() => {
  jest.clearAllMocks();
  process.env.RAZORPAY_KEY_SECRET = SECRET;
  mockGetBookingsBatch.mockResolvedValue([booking()]);
  mockFindByRazorpayPaymentId.mockResolvedValue(null);
  mockFindByRazorpayOrderId.mockResolvedValue(serverOrder());
  mockCapturePaymentForOrder.mockResolvedValue({
    id: 'payment-1',
    booking_id: 'booking-uuid',
    user_id: 'user-1',
    amount: 250,
    payment_status: 'Captured',
  });
  mockFetchOrder.mockResolvedValue(gatewayOrder());
  mockFetchPayment.mockResolvedValue(gatewayPayment());
});

describe('POST /api/payments (direct capture) is retired', () => {
  it('answers 410 and never creates a Captured row from client input', async () => {
    const res = response();

    await processPayment({
      body: { booking_id: 'booking-1', amount: 1, payment_method: 'online' },
      user: { _id: 'user-1' },
    } as any, res);

    expect(res.statusCode).toBe(410);
    expect(res.payload.code).toBe('DIRECT_PAYMENT_RETIRED');
    expect(mockCreatePayment).not.toHaveBeenCalled();
  });
});

describe('POST /api/payments/verify capture binding', () => {
  it('rejects a Razorpay order this server never created', async () => {
    mockFindByRazorpayOrderId.mockResolvedValue(null);
    const res = response();

    await verifyRazorpayPayment(verifyRequest() as any, res);

    expect(res.statusCode).toBe(400);
    expect(res.payload.message).toContain('was not created by this server');
    expect(mockCapturePaymentForOrder).not.toHaveBeenCalled();
  });

  it('rejects a receipt that names a different booking', async () => {
    mockFetchOrder.mockResolvedValue(gatewayOrder({ receipt: 'bk_someone-else' }));
    const res = response();

    await verifyRazorpayPayment(verifyRequest() as any, res);

    expect(res.statusCode).toBe(400);
    expect(res.payload.message).toContain('receipt mismatch');
    expect(mockCapturePaymentForOrder).not.toHaveBeenCalled();
  });

  it('rejects a capture whose amount differs from the authoritative booking total', async () => {
    // The gateway is internally consistent (order and payment agree) but the
    // amount is not the booking total, so only the booking binding can catch it.
    mockFetchOrder.mockResolvedValue(gatewayOrder({ amount: 100, amount_paid: 100 }));
    mockFetchPayment.mockResolvedValue(gatewayPayment({ amount: 100 }));
    const res = response();

    await verifyRazorpayPayment(verifyRequest() as any, res);

    expect(res.statusCode).toBe(400);
    expect(res.payload.message).toContain('amount');
    expect(mockCapturePaymentForOrder).not.toHaveBeenCalled();
  });

  it('rejects a capture where the gateway order and payment disagree', async () => {
    mockFetchPayment.mockResolvedValue(gatewayPayment({ amount: 100 }));
    const res = response();

    await verifyRazorpayPayment(verifyRequest() as any, res);

    expect(res.statusCode).toBe(409);
    expect(mockCapturePaymentForOrder).not.toHaveBeenCalled();
  });

  it('rejects a payment that is only authorized in the gateway', async () => {
    mockFetchPayment.mockResolvedValue(gatewayPayment({ status: 'authorized' }));
    const res = response();

    await verifyRazorpayPayment(verifyRequest() as any, res);

    expect(res.statusCode).toBe(409);
    expect(mockCapturePaymentForOrder).not.toHaveBeenCalled();
  });

  it('rejects a payment that belongs to a different order', async () => {
    mockFetchPayment.mockResolvedValue(gatewayPayment({ order_id: 'order_other' }));
    const res = response();

    await verifyRazorpayPayment(verifyRequest() as any, res);

    expect(res.statusCode).toBe(409);
    expect(mockCapturePaymentForOrder).not.toHaveBeenCalled();
  });

  it('captures through the server-created order binding', async () => {
    const res = response();

    await verifyRazorpayPayment(verifyRequest() as any, res);

    expect(res.statusCode).toBe(200);
    expect(res.payload.success).toBe(true);
    expect(mockCapturePaymentForOrder).toHaveBeenCalledTimes(1);
    expect(mockCapturePaymentForOrder).toHaveBeenCalledWith(expect.objectContaining({
      razorpayOrderId: ORDER_ID,
      razorpayPaymentId: PAYMENT_ID,
      bookingId: 'booking-1',
      userId: 'user-1',
      amount: 250,
      currency: 'INR',
    }));
  });

  it('proves the binding again before replaying an already captured payment', async () => {
    mockFindByRazorpayPaymentId.mockResolvedValue(serverOrder({
      payment_status: 'Captured',
      razorpay_payment_id: PAYMENT_ID,
    }));
    const res = response();

    await verifyRazorpayPayment(verifyRequest() as any, res);

    expect(res.statusCode).toBe(200);
    expect(res.payload.message).toBe('Payment already verified');
    // The replay is only successful because the binding was proven again.
    expect(mockCapturePaymentForOrder).toHaveBeenCalledTimes(1);
  });
});

describe('internal verification fallback', () => {
  it('never promotes an authorized gateway payment to Captured', async () => {
    mockFindById.mockResolvedValue({
      id: 'payment-1',
      booking_id: 'booking-uuid',
      user_id: 'user-1',
      amount: 250,
      currency: 'INR',
      payment_status: 'Authorized',
      razorpay_order_id: ORDER_ID,
      razorpay_payment_id: PAYMENT_ID,
    });
    mockFetchPayment.mockResolvedValue(gatewayPayment({ status: 'authorized' }));
    mockUpdatePaymentStatus.mockResolvedValue(null);
    const res = response();

    await getPaymentForVerification({ params: { id: 'payment-1' } } as any, res);

    expect(res.statusCode).toBe(200);
    expect(res.payload.verified).toBe(false);
    expect(res.payload.payment.payment_status).toBe('Authorized');
    expect(mockUpdatePaymentStatus).not.toHaveBeenCalled();
  });

  it('promotes a proven gateway capture to Captured', async () => {
    mockFindById.mockResolvedValue({
      id: 'payment-1',
      booking_id: 'booking-uuid',
      user_id: 'user-1',
      amount: 250,
      currency: 'INR',
      payment_status: 'Created',
      razorpay_order_id: ORDER_ID,
      razorpay_payment_id: PAYMENT_ID,
    });
    // The receipt names the booking display id, one of the aliases the
    // internal fallback can resolve from the booking record.
    mockFetchOrder.mockResolvedValue(gatewayOrder({ receipt: 'bk_BK-1' }));
    mockUpdatePaymentStatus.mockResolvedValue({
      id: 'payment-1',
      payment_status: 'Captured',
      booking_id: 'booking-uuid',
      user_id: 'user-1',
      amount: 250,
    });
    const res = response();

    await getPaymentForVerification({ params: { id: 'payment-1' } } as any, res);

    expect(res.statusCode).toBe(200);
    expect(res.payload.verified).toBe(true);
    expect(mockUpdatePaymentStatus).toHaveBeenCalledWith(
      'payment-1',
      'Captured',
      expect.any(String)
    );
  });

  it('leaves the row untouched when the receipt cannot be bound to the booking', async () => {
    mockFindById.mockResolvedValue({
      id: 'payment-1',
      booking_id: 'booking-uuid',
      user_id: 'user-1',
      amount: 250,
      currency: 'INR',
      payment_status: 'Created',
      razorpay_order_id: ORDER_ID,
      razorpay_payment_id: PAYMENT_ID,
    });
    mockFetchOrder.mockResolvedValue(gatewayOrder({ receipt: 'bk_unknown-alias' }));
    const res = response();

    await getPaymentForVerification({ params: { id: 'payment-1' } } as any, res);

    expect(res.statusCode).toBe(200);
    expect(res.payload.verified).toBe(false);
    expect(mockUpdatePaymentStatus).not.toHaveBeenCalled();
  });
});

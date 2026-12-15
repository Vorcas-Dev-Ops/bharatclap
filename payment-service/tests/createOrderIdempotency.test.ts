const mockGetBookingsBatch = jest.fn();
const mockCreateGatewayOrder = jest.fn();
const mockFetchGatewayOrder = jest.fn();
const mockFindExistingPaid = jest.fn();
const mockFindPendingOrder = jest.fn();
const mockFindByIdempotencyKey = jest.fn();
const mockReserveIdempotencyKey = jest.fn();
const mockAttachRazorpayOrder = jest.fn();
const mockAttachIdempotencyKey = jest.fn();
const mockReleaseIdempotencyReservation = jest.fn();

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
  sendNotification: jest.fn(async () => undefined),
}));

jest.mock('../src/repositories/paymentRepository', () => ({
  PaymentRepository: {
    findExistingPaid: (...args: any[]) => mockFindExistingPaid(...args),
    findPendingOrder: (...args: any[]) => mockFindPendingOrder(...args),
    findByIdempotencyKey: (...args: any[]) => mockFindByIdempotencyKey(...args),
    reserveIdempotencyKey: (...args: any[]) => mockReserveIdempotencyKey(...args),
    attachRazorpayOrder: (...args: any[]) => mockAttachRazorpayOrder(...args),
    attachIdempotencyKey: (...args: any[]) => mockAttachIdempotencyKey(...args),
    releaseIdempotencyReservation: (...args: any[]) => mockReleaseIdempotencyReservation(...args),
    findById: jest.fn(async () => null),
    findByBookingId: jest.fn(async () => null),
    findByRazorpayPaymentId: jest.fn(async () => null),
    findByRazorpayOrderId: jest.fn(async () => null),
    findByTransactionId: jest.fn(async () => null),
    createPayment: jest.fn(),
    createOutboxEvent: jest.fn(async () => undefined),
    updatePaymentStatus: jest.fn(),
    capturePaymentForOrder: jest.fn(),
    upsertPaymentByRazorpayPaymentId: jest.fn(),
  },
  isPaymentCaptured: (status: any) =>
    ['captured', 'completed', 'paid', 'successful'].includes(String(status || '').trim().toLowerCase()),
  PaymentStateError: class PaymentStateError extends Error {},
}));

jest.mock('../src/config/razorpay', () => ({
  __esModule: true,
  default: {
    orders: {
      create: (...args: any[]) => mockCreateGatewayOrder(...args),
      fetch: (...args: any[]) => mockFetchGatewayOrder(...args),
    },
    payments: { fetch: jest.fn(async () => ({})) },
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

import { createRazorpayOrder } from '../src/controllers/paymentController';

const IDEMPOTENCY_KEY = 'idem-key-1';

const response = () => {
  const res: any = {
    statusCode: 0,
    payload: null,
    status(code: number) { this.statusCode = code; return this; },
    json(data: any) { this.payload = data; return this; },
  };
  return res;
};

const request = (overrides: any = {}) => ({
  body: { booking_id: 'booking-1', ...(overrides.body ?? {}) },
  headers: overrides.headers ?? { 'idempotency-key': IDEMPOTENCY_KEY },
  user: overrides.user ?? { _id: 'user-1' },
});

const booking = (overrides: any = {}) => ({
  _id: 'booking-uuid',
  id: 'booking-uuid',
  booking_id: 'BK-1',
  user_id: 'user-1',
  payable_amount: 250,
  payment_status: 'pending',
  status: 'pending',
  ...overrides,
});

let consoleError: jest.SpyInstance;

beforeEach(() => {
  jest.clearAllMocks();
  consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);

  process.env.RAZORPAY_KEY_ID = 'rzp_test_key';

  mockGetBookingsBatch.mockResolvedValue([booking()]);
  mockFindExistingPaid.mockResolvedValue(null);
  mockFindPendingOrder.mockResolvedValue(null);
  mockFindByIdempotencyKey.mockResolvedValue(null);
  // The controller awaits these and chains `.catch()` on them, so they have to
  // resolve rather than return undefined.
  mockAttachRazorpayOrder.mockResolvedValue(undefined);
  mockAttachIdempotencyKey.mockResolvedValue(undefined);
  mockReleaseIdempotencyReservation.mockResolvedValue(undefined);
  mockReserveIdempotencyKey.mockResolvedValue({
    reserved: true,
    payment: { id: 'payment-1', amount: 250, currency: 'INR' },
  });
  mockCreateGatewayOrder.mockResolvedValue({
    id: 'order_1',
    amount: 25000,
    currency: 'INR',
    status: 'created',
  });
  mockFetchGatewayOrder.mockResolvedValue({ id: 'order_pending', status: 'created', amount_paid: 0 });
});

afterEach(() => {
  consoleError.mockRestore();
});

describe('POST /api/payments/create-order requires an idempotency key', () => {
  it('rejects a request without the key and never calls the gateway', async () => {
    const res = response();

    await createRazorpayOrder(request({ headers: {} }) as any, res);

    expect(res.statusCode).toBe(400);
    expect(res.payload.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    expect(mockCreateGatewayOrder).not.toHaveBeenCalled();
    expect(mockReserveIdempotencyKey).not.toHaveBeenCalled();
  });

  it('rejects an over-long key rather than truncating it into another key', async () => {
    const res = response();

    await createRazorpayOrder(request({ headers: { 'idempotency-key': 'k'.repeat(256) } }) as any, res);

    expect(res.statusCode).toBe(400);
    expect(res.payload.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    expect(mockCreateGatewayOrder).not.toHaveBeenCalled();
  });

  it('accepts the key from the body when the client cannot set a header', async () => {
    const res = response();

    await createRazorpayOrder(
      request({ headers: {}, body: { idempotency_key: IDEMPOTENCY_KEY } }) as any,
      res
    );

    expect(res.statusCode).toBe(201);
    expect(mockReserveIdempotencyKey).toHaveBeenCalledWith(
      expect.objectContaining({ idempotencyKey: IDEMPOTENCY_KEY })
    );
  });
});

describe('POST /api/payments/create-order creates exactly one gateway order per key', () => {
  it('claims the key, creates the order and binds the order to the claim', async () => {
    const res = response();

    await createRazorpayOrder(request() as any, res);

    expect(res.statusCode).toBe(201);
    expect(res.payload.razorpay_order_id).toBe('order_1');
    expect(mockCreateGatewayOrder).toHaveBeenCalledTimes(1);
    expect(mockAttachRazorpayOrder).toHaveBeenCalledWith('payment-1', 'order_1');
  });

  it('takes the amount from the booking, never from the request body', async () => {
    const res = response();

    await createRazorpayOrder(request({ body: { amount: 999999 } }) as any, res);

    expect(res.statusCode).toBe(201);
    expect(mockCreateGatewayOrder).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 25000, currency: 'INR', receipt: 'bk_booking-1' })
    );
  });

  it('replays the original order when the same key arrives again', async () => {
    mockFindByIdempotencyKey.mockResolvedValue({
      id: 'payment-1',
      amount: 250,
      razorpay_order_id: 'order_1',
    });
    const res = response();

    await createRazorpayOrder(request() as any, res);

    expect(res.statusCode).toBe(200);
    expect(res.payload.razorpay_order_id).toBe('order_1');
    expect(res.payload.reused).toBe(true);
    expect(res.payload.idempotent_replay).toBe(true);
    // No second gateway order.
    expect(mockCreateGatewayOrder).not.toHaveBeenCalled();
    expect(mockReserveIdempotencyKey).not.toHaveBeenCalled();
  });

  it('answers 409 while the first request for the key is still in flight', async () => {
    mockFindByIdempotencyKey.mockResolvedValue({
      id: 'payment-1',
      amount: 250,
      razorpay_order_id: null,
    });
    const res = response();

    await createRazorpayOrder(request() as any, res);

    expect(res.statusCode).toBe(409);
    expect(res.payload.code).toBe('IDEMPOTENCY_KEY_IN_PROGRESS');
    expect(mockCreateGatewayOrder).not.toHaveBeenCalled();
  });

  it('returns the winning order when another request won the key race', async () => {
    mockReserveIdempotencyKey.mockResolvedValue({
      reserved: false,
      payment: { id: 'payment-2', amount: 250, razorpay_order_id: 'order_winner' },
    });
    const res = response();

    await createRazorpayOrder(request() as any, res);

    expect(res.statusCode).toBe(200);
    expect(res.payload.razorpay_order_id).toBe('order_winner');
    expect(res.payload.idempotent_replay).toBe(true);
    expect(mockCreateGatewayOrder).not.toHaveBeenCalled();
  });

  it('answers 409 when the key race was lost and no order exists yet', async () => {
    mockReserveIdempotencyKey.mockResolvedValue({
      reserved: false,
      payment: { id: 'payment-2', amount: 250, razorpay_order_id: null },
    });
    const res = response();

    await createRazorpayOrder(request() as any, res);

    expect(res.statusCode).toBe(409);
    expect(res.payload.code).toBe('IDEMPOTENCY_KEY_IN_PROGRESS');
    expect(mockCreateGatewayOrder).not.toHaveBeenCalled();
  });

  it('binds the key to a reused pending order instead of creating a second one', async () => {
    mockFindPendingOrder.mockResolvedValue({
      id: 'payment-pending',
      amount: 250,
      payment_status: 'Created',
      razorpay_order_id: 'order_pending',
    });
    const res = response();

    await createRazorpayOrder(request() as any, res);

    expect(res.statusCode).toBe(200);
    expect(res.payload.razorpay_order_id).toBe('order_pending');
    expect(res.payload.reused).toBe(true);
    expect(mockAttachIdempotencyKey).toHaveBeenCalledWith('payment-pending', IDEMPOTENCY_KEY);
    expect(mockCreateGatewayOrder).not.toHaveBeenCalled();
  });

  it('releases the claim when the gateway call fails, so the client can retry', async () => {
    mockCreateGatewayOrder.mockRejectedValue(new Error('gateway down'));
    const res = response();

    await createRazorpayOrder(request() as any, res);

    expect(res.statusCode).toBe(500);
    expect(mockReleaseIdempotencyReservation).toHaveBeenCalledWith('payment-1');
  });
});
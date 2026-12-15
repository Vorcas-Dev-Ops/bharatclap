const mockGetBookingsBatch = jest.fn();
const mockSendNotification = jest.fn(async () => undefined);
const mockFindActive = jest.fn();
const mockFindLatest = jest.fn();
const mockFindByQrId = jest.fn();
const mockCreateQr = jest.fn();
const mockUpdateQr = jest.fn();
const mockUpsertPayment = jest.fn();
const mockFindPayment = jest.fn();
const mockFindExistingPaid = jest.fn();
const mockReassignPayment = jest.fn();

class MockPaymentStateError extends Error {}

const mockCreateOutbox = jest.fn();
const mockMoveToDlq = jest.fn();
const mockUpsertWebhook = jest.fn();
const mockUpdateWebhookResult = jest.fn();
const mockQrCreate = jest.fn();
const mockFetchPayment = jest.fn();

jest.mock('../src/utils/internalApi', () => ({
  getBookingsBatch: (...args: any[]) => mockGetBookingsBatch(...args),
  sendNotification: mockSendNotification,
}));

jest.mock('../src/repositories/razorpayQrRepository', () => ({
  RazorpayQrRepository: {
    findActiveByBookingId: (...args: any[]) => mockFindActive(...args),
    findLatestByBookingId: (...args: any[]) => mockFindLatest(...args),
    findByRazorpayQrId: (...args: any[]) => mockFindByQrId(...args),
    createQr: (...args: any[]) => mockCreateQr(...args),
    updateQr: (...args: any[]) => mockUpdateQr(...args),
  },
}));

jest.mock('../src/repositories/paymentRepository', () => ({
  PaymentRepository: {
    upsertPaymentByRazorpayPaymentId: (...args: any[]) => mockUpsertPayment(...args),
    findByRazorpayPaymentId: (...args: any[]) => mockFindPayment(...args),
    findExistingPaid: (...args: any[]) => mockFindExistingPaid(...args),
    reassignQrPaymentCustomer: (...args: any[]) => mockReassignPayment(...args),
    createOutboxEvent: (...args: any[]) => mockCreateOutbox(...args),
    moveToDlq: (...args: any[]) => mockMoveToDlq(...args),
    upsertWebhookLog: (...args: any[]) => mockUpsertWebhook(...args),
    updateWebhookResult: (...args: any[]) => mockUpdateWebhookResult(...args),
  },
  PaymentStateError: MockPaymentStateError,
}));

jest.mock('../src/config/razorpay', () => ({
  __esModule: true,
  default: {
    qrCode: { create: (...args: any[]) => mockQrCreate(...args) },
    payments: { fetch: (...args: any[]) => mockFetchPayment(...args) },
  },
}));

jest.mock('axios', () => ({
  __esModule: true,
  default: { post: jest.fn(async () => ({ data: {} })) },
}));

// The shared barrel stays REAL apart from `Money`, whose paise arithmetic this
// suite pins down. A partial mock that listed only `Money` used to break the
// handler with "resolveWebhookSecret is not a function" the moment a controller
// started importing the webhook-secret resolver from the barrel - and the
// resolver is exactly what this suite is here to exercise.
jest.mock('@bharatclap/shared', () => {
  const actual = jest.requireActual('@bharatclap/shared');
  return {
    __esModule: true,
    ...actual,
    Money: {
      from: (value: any) => Number(value),
      fromPaise: (value: any) => ({
        toNumber: () => Number(value) / 100,
        toDisplay: () => `₹${(Number(value) / 100).toFixed(2)}`,
      }),
      toPaise: (value: any) => Math.round(Number(value) * 100),
    },
  };
});

import crypto from 'crypto';
import {
  createRazorpayBookingQr,
  getRazorpayQrStatus,
  handleRazorpayQrWebhook,
} from '../src/controllers/razorpayQrController';

const response = () => {
  const res: any = {
    statusCode: 0,
    payload: null,
    req: {},
    status(code: number) { this.statusCode = code; return this; },
    json(data: any) { this.payload = data; return this; },
  };
  return res;
};

const booking = (overrides: any = {}) => ({
  id: '11111111-1111-4111-8111-111111111111',
  _id: '11111111-1111-4111-8111-111111111111',
  booking_id: 'BK-1001',
  user_id: '22222222-2222-4222-8222-222222222222',
  provider_id: '33333333-3333-4333-8333-333333333333',
  payable_amount: 249.5,
  payment_status: 'pending',
  status: 'accepted',
  ...overrides,
});

beforeEach(() => {
  jest.clearAllMocks();
  process.env.RAZORPAY_WEBHOOK_SECRET = 'whsec_qr_test';
  mockGetBookingsBatch.mockResolvedValue([booking()]);
  mockFindActive.mockResolvedValue(null);
  mockUpdateQr.mockResolvedValue({});
  mockUpsertPayment.mockResolvedValue({ id: 'payment-1', _id: 'payment-1' });
  mockFindPayment.mockResolvedValue(null);
  mockFindExistingPaid.mockResolvedValue(null);
  mockReassignPayment.mockResolvedValue({ id: 'payment-1' });
  mockCreateOutbox.mockResolvedValue(undefined);
  mockMoveToDlq.mockResolvedValue(undefined);
  mockUpsertWebhook.mockResolvedValue({ isDuplicate: false });
  mockFetchPayment.mockImplementation(async (id: string) => ({
    id,
    status: 'captured',
    amount: 24950,
    currency: 'INR',
    notes: {},
  }));
});

describe('Razorpay booking QR authorization and lifecycle', () => {
  it('fails closed when booking ownership cannot be established', async () => {
    mockGetBookingsBatch.mockResolvedValue([booking({ user_id: null })]);
    const res = response();
    await createRazorpayBookingQr({ body: { booking_id: 'BK-1001' }, user: { _id: 'customer-1' } } as any, res);
    expect(res.statusCode).toBe(403);
    expect(mockQrCreate).not.toHaveBeenCalled();
  });

  it('rejects a stranger before reading QR state', async () => {
    const res = response();
    await getRazorpayQrStatus({ params: { bookingId: 'BK-1001' }, user: { _id: 'stranger' } } as any, res);
    expect(res.statusCode).toBe(403);
    expect(mockFindLatest).not.toHaveBeenCalled();
  });

  it('returns terminal QR states using the canonical booking id', async () => {
    mockFindLatest.mockResolvedValue({
      id: 'qr-row-1',
      booking_id: booking().id,
      status: 'PAID',
      amount_paise: 24950,
      currency: 'INR',
      razorpay_qr_id: 'qr_1',
      qr_payload: 'https://example.test/qr.png',
      expires_at: new Date('2030-01-01T00:00:00Z'),
    });
    const res = response();
    await getRazorpayQrStatus({
      params: { bookingId: 'BK-1001' },
      user: { _id: booking().user_id },
    } as any, res);
    expect(res.statusCode).toBe(200);
    expect(mockFindLatest).toHaveBeenCalledWith(booking().id);
    expect(res.payload.status).toBe('PAID');
  });

  it('does not treat service completion as payment proof', async () => {
    mockGetBookingsBatch.mockResolvedValue([booking({ status: 'service_completed' })]);
    mockQrCreate.mockResolvedValue({ id: 'qr_new', image_url: 'https://example.test/qr.png' });
    mockCreateQr.mockResolvedValue({
      _id: 'qr-row-new',
      booking_id: booking().id,
      razorpay_qr_id: 'qr_new',
      amount_paise: 24950,
      currency: 'INR',
      status: 'PENDING',
      qr_payload: 'https://example.test/qr.png',
      expires_at: new Date('2030-01-01T00:00:00Z'),
    });

    const res = response();
    await createRazorpayBookingQr({ body: { booking_id: 'BK-1001' }, user: { _id: booking().user_id } } as any, res);

    expect(res.statusCode).toBe(201);
    expect(mockFindExistingPaid).toHaveBeenCalledWith(booking().id);
    expect(mockQrCreate).toHaveBeenCalledTimes(1);
  });

  it('blocks a second QR when a captured payment row already exists', async () => {
    mockFindExistingPaid.mockResolvedValue({ id: 'captured-payment' });
    const res = response();
    await createRazorpayBookingQr({ body: { booking_id: 'BK-1001' }, user: { _id: booking().user_id } } as any, res);

    expect(res.statusCode).toBe(409);
    expect(mockQrCreate).not.toHaveBeenCalled();
  });

  it('rejects QR notes that name a customer other than the booking owner', async () => {
    const body = {
      event: 'qr_code.credited',
      payload: {
        qr_code: { entity: { id: 'qr_1' } },
        payment: { entity: { id: 'pay_1', amount: 24950 } },
      },
    };
    const rawBody = Buffer.from(JSON.stringify(body));
    const signature = crypto.createHmac('sha256', 'whsec_qr_test').update(rawBody).digest('hex');
    mockFindByQrId.mockResolvedValue({
      id: 'qr-row-1',
      booking_id: booking().id,
      amount_paise: 24950,
      razorpay_qr_id: 'qr_1',
      notes: { customer_id: 'attacker-customer' },
    });

    const res = response();
    await handleRazorpayQrWebhook({
      body,
      rawBody,
      headers: { 'x-razorpay-signature': signature, 'x-razorpay-event-id': 'evt_customer_mismatch' },
    } as any, res);

    expect(res.statusCode).toBe(409);
    expect(mockUpsertPayment).not.toHaveBeenCalled();
    expect(mockReassignPayment).not.toHaveBeenCalled();
  });

  it('credits and notifies the customer, then repairs legacy ownership', async () => {
    const body = {
      event: 'qr_code.credited',
      payload: {
        qr_code: { entity: { id: 'qr_1' } },
        payment: { entity: { id: 'pay_1', amount: 24950 } },
      },
    };
    const rawBody = Buffer.from(JSON.stringify(body));
    const signature = crypto.createHmac('sha256', 'whsec_qr_test').update(rawBody).digest('hex');
    mockFindByQrId.mockResolvedValue({
      id: 'qr-row-1',
      booking_id: booking().id,
      provider_id: booking().provider_id,
      amount_paise: 24950,
      razorpay_qr_id: 'qr_1',
      notes: { customer_id: booking().user_id },
    });
    mockFindPayment.mockResolvedValue({
      id: 'payment-1',
      booking_id: booking().id,
      user_id: booking().provider_id,
      amount: 249.5,
      currency: 'INR',
      payment_status: 'Captured',
    });
    const res = response();
    await handleRazorpayQrWebhook({
      body,
      rawBody,
      headers: { 'x-razorpay-signature': signature, 'x-razorpay-event-id': 'evt_1' },
    } as any, res);

    expect(res.payload).toMatchObject({ success: true });
    expect(res.statusCode).toBe(200);
    expect(mockUpsertPayment).toHaveBeenCalledWith(expect.objectContaining({
      bookingId: booking().id,
      userId: booking().user_id,
      amount: 249.5,
    }));
    expect(mockReassignPayment).toHaveBeenCalledWith('payment-1', booking().user_id, booking().id);
    expect(mockCreateOutbox).toHaveBeenCalledWith(expect.objectContaining({
      eventId: 'payment.completed:payment-1',
      eventType: 'PaymentCompleted',
    }));
    expect(mockSendNotification).toHaveBeenCalledWith(
      booking().user_id,
      'Payment Successful',
      expect.any(String),
      'payment_alert',
      { booking_id: booking().id }
    );
  });

  it('does not credit a payment when the webhook amount mismatches', async () => {
    const body = {
      event: 'qr_code.credited',
      payload: {
        qr_code: { entity: { id: 'qr_1' } },
        payment: { entity: { id: 'pay_1', amount: 100 } },
      },
    };
    const rawBody = Buffer.from(JSON.stringify(body));
    const signature = crypto.createHmac('sha256', 'whsec_qr_test').update(rawBody).digest('hex');
    mockFetchPayment.mockResolvedValue({
      id: 'pay_1',
      status: 'captured',
      amount: 100,
      currency: 'INR',
      notes: {},
    });
    mockFindByQrId.mockResolvedValue({
      id: 'qr-row-1',
      booking_id: booking().id,
      amount_paise: 24950,
      razorpay_qr_id: 'qr_1',
      notes: { customer_id: booking().user_id },
    });
    const res = response();
    await handleRazorpayQrWebhook({
      body,
      rawBody,
      headers: { 'x-razorpay-signature': signature, 'x-razorpay-event-id': 'evt_2' },
    } as any, res);
    expect(res.statusCode).toBe(400);
    expect(mockUpdateQr).toHaveBeenCalledWith('qr-row-1', expect.objectContaining({ status: 'MISMATCH' }));
    expect(mockUpsertPayment).not.toHaveBeenCalled();
  });

  it('rejects a credited event without a real payment ID instead of fabricating one', async () => {
    const body = {
      event: 'qr_code.credited',
      payload: { qr_code: { entity: { id: 'qr_1', payment_amount: 24950 } } },
    };
    const rawBody = Buffer.from(JSON.stringify(body));
    const signature = crypto.createHmac('sha256', 'whsec_qr_test').update(rawBody).digest('hex');
    const res = response();
    await handleRazorpayQrWebhook({
      body,
      rawBody,
      headers: { 'x-razorpay-signature': signature, 'x-razorpay-event-id': 'evt_missing_payment' },
    } as any, res);

    expect(res.statusCode).toBe(400);
    expect(mockFetchPayment).not.toHaveBeenCalled();
    expect(mockUpsertPayment).not.toHaveBeenCalled();
    expect(mockMoveToDlq).toHaveBeenCalledWith('evt_missing_payment', 'MISSING_PAYMENT_ID', body);
  });

  it('does not capture an authorized QR payment', async () => {
    const body = {
      event: 'payment.captured',
      payload: { payment: { entity: { id: 'pay_authorized', amount: 24950 } } },
    };
    const rawBody = Buffer.from(JSON.stringify(body));
    const signature = crypto.createHmac('sha256', 'whsec_qr_test').update(rawBody).digest('hex');
    mockFetchPayment.mockResolvedValue({
      id: 'pay_authorized',
      status: 'authorized',
      amount: 24950,
      currency: 'INR',
      notes: {},
    });
    const res = response();
    await handleRazorpayQrWebhook({
      body,
      rawBody,
      headers: { 'x-razorpay-signature': signature, 'x-razorpay-event-id': 'evt_authorized' },
    } as any, res);

    expect(res.statusCode).toBe(409);
    expect(res.payload.code).toBe('PAYMENT_NOT_CAPTURED');
    expect(mockUpsertPayment).not.toHaveBeenCalled();
  });

  it('rejects a gateway payment already bound to another booking', async () => {
    const body = {
      event: 'qr_code.credited',
      payload: {
        qr_code: { entity: { id: 'qr_1' } },
        payment: { entity: { id: 'pay_reused', amount: 24950 } },
      },
    };
    const rawBody = Buffer.from(JSON.stringify(body));
    const signature = crypto.createHmac('sha256', 'whsec_qr_test').update(rawBody).digest('hex');
    mockFetchPayment.mockResolvedValue({
      id: 'pay_reused',
      status: 'captured',
      amount: 24950,
      currency: 'INR',
      notes: {},
    });
    mockFindByQrId.mockResolvedValue({
      id: 'qr-row-1',
      booking_id: booking().id,
      amount_paise: 24950,
      razorpay_qr_id: 'qr_1',
      notes: { customer_id: booking().user_id },
    });
    mockFindPayment.mockResolvedValue({
      id: 'payment-other',
      booking_id: '99999999-9999-4999-8999-999999999999',
      user_id: booking().user_id,
      amount: 249.5,
      currency: 'INR',
      payment_status: 'Captured',
    });
    const res = response();
    await handleRazorpayQrWebhook({
      body,
      rawBody,
      headers: { 'x-razorpay-signature': signature, 'x-razorpay-event-id': 'evt_reused' },
    } as any, res);

    expect(res.statusCode).toBe(409);
    expect(mockReassignPayment).not.toHaveBeenCalled();
    expect(mockUpsertPayment).not.toHaveBeenCalled();
  });
});

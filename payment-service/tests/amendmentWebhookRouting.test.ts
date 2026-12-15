/**
 * amendmentWebhookRouting.test.ts
 *
 * P0 contract: a `payment_link.paid` webhook whose link notes carry an
 * explicit `amendment_ref` MUST be routed to the amendment delta handler
 * (`/internal/amendment-payment/confirmed`) and MUST NEVER fall through to
 * the parent booking's UPI collection handler — an amendment delta payment
 * may not overwrite the original booking collection. Failure is fail-closed:
 * the event is DLQ'd for redelivery review, never rerouted.
 *
 * Exercises the real `handleRazorpayWebhook` with mocked axios + repository
 * boundaries and a genuine HMAC signature.
 */

jest.mock('axios', () => ({
  __esModule: true,
  default: { post: jest.fn(async () => ({ data: {} })) },
}));

const dlq: jest.Mock = jest.fn(async () => undefined);
const webhookResult: jest.Mock = jest.fn(async () => undefined);
jest.mock('../src/repositories/paymentRepository', () => ({
  __esModule: true,
  PaymentRepository: {
    moveToDlq: (...args: any[]) => dlq(...args),
    updateWebhookResult: (...args: any[]) => webhookResult(...args),
    findByRazorpayOrderId: jest.fn(async () => null),
    findByRazorpayPaymentId: jest.fn(async () => null),
    updatePaymentStatus: jest.fn(async () => undefined),
  },
  isPaymentCaptured: () => false,
}));

jest.mock('../src/utils/internalApi', () => ({
  __esModule: true,
  getBookingsBatch: jest.fn(async () => []),
  getCatalogBatch: jest.fn(async () => []),
  getUserCartInternal: jest.fn(async () => null),
  getUsersBatch: jest.fn(async () => []),
  getProvidersBatch: jest.fn(async () => []),
  getAddressesBatch: jest.fn(async () => []),
  sendNotification: jest.fn(async () => undefined),
}));

jest.mock('../src/config/razorpay', () => ({
  __esModule: true,
  default: { payments: { refund: jest.fn(async () => ({})) } },
}));

jest.mock('../src/config/db', () => ({
  __esModule: true,
  getDb: jest.fn(() => ({ query: jest.fn(async () => ({ rows: [] })) })),
}));

// Everything in the shared barrel stays real except the two members this suite
// has to control: `Money` (deterministic paise arithmetic) and
// `postPaymentCaptured` (it writes ledger rows). The webhook-secret resolver
// has to be the real one - the suite signs the payload with the secret the
// resolver is supposed to read, so a stubbed resolver would prove nothing.
jest.mock('@bharatclap/shared', () => {
  const actual = jest.requireActual('@bharatclap/shared');
  return {
    __esModule: true,
    ...actual,
    Money: {
      toPaise: (v: any) => Number(v) * 100,
      from: (v: any) => v,
      fromPaise: (p: any) => ({ toDisplay: () => `₹${p / 100}` }),
    },
    postPaymentCaptured: jest.fn(async () => undefined),
  };
});

import crypto from 'crypto';
import axios from 'axios';
import { handleRazorpayWebhook } from '../src/controllers/paymentController';

const SECRET = 'whsec_amendment_routing_test';

const AMENDMENT_URL = '/api/bookings/internal/amendment-payment/confirmed';
const UPI_COLLECTION_URL = '/api/bookings/internal/payment-collection/upi-confirmed';

const callWebhook = async (body: any, eventId = 'evt_link_1') => {
  const rawBody = Buffer.from(JSON.stringify(body));
  const signature = crypto.createHmac('sha256', SECRET).update(rawBody).digest('hex');
  const req: any = {
    headers: { 'x-razorpay-signature': signature, 'x-razorpay-event-id': eventId },
    body,
    rawBody,
  };
  const res: any = {
    statusCode: 0,
    payload: null as any,
    status(code: number) { this.statusCode = code; return this; },
    json(data: any) { this.payload = data; return this; },
  };
  await handleRazorpayWebhook(req, res);
  return res;
};

const linkPaidEvent = (notes: any, referenceId?: string) => ({
  event: 'payment_link.paid',
  payload: {
    payment_link: {
      entity: {
        id: 'plink_100',
        amount: 25000, // ₹250 delta
        reference_id: referenceId,
        notes,
      },
    },
    payment: { entity: { id: 'pay_txn_1' } },
  },
});

beforeEach(() => {
  process.env.RAZORPAY_WEBHOOK_SECRET = SECRET;
  (axios.post as jest.Mock).mockClear();
  (axios.post as jest.Mock).mockResolvedValue({ data: {} });
  dlq.mockClear();
  webhookResult.mockClear();
});

describe('payment_link.paid amendment routing (P0-1)', () => {
  it('routes a delta link to the amendment handler even when it also references the parent booking', async () => {
    const res = await callWebhook(linkPaidEvent(
      { booking_id: 'BK_ORIG_1', amendment_ref: 'amend-42' },
      'BK_ORIG_1',
    ));

    const posts = (axios.post as jest.Mock).mock.calls.map((c) => String(c[0]));
    const amendmentCall = (axios.post as jest.Mock).mock.calls
      .find((c) => String(c[0]).includes(AMENDMENT_URL));

    expect(amendmentCall).toBeDefined();
    // The parent UPI collection handler must never see a delta payment.
    expect(posts.some((u) => u.includes(UPI_COLLECTION_URL))).toBe(false);
    expect(amendmentCall![1]).toMatchObject({
      amendment_id: 'amend-42',
      transaction_id: 'pay_txn_1',
      webhook_idempotency_key: 'wh:evt_link_1',
    });
    expect(res.statusCode).toBe(200);
    expect(dlq).not.toHaveBeenCalled();
  });

  it('keeps the original booking collection path for links without an amendment_ref', async () => {
    const res = await callWebhook(linkPaidEvent({ booking_id: 'BK_ORIG_1' }, 'BK_ORIG_1'));

    const posts = (axios.post as jest.Mock).mock.calls.map((c) => String(c[0]));
    expect(posts.some((u) => u.includes(UPI_COLLECTION_URL))).toBe(true);
    expect(posts.some((u) => u.includes(AMENDMENT_URL))).toBe(false);
    expect(res.statusCode).toBe(200);
  });

  it('fails closed: a delta confirmation error is DLQ-ed and never falls through to the parent collection', async () => {
    (axios.post as jest.Mock).mockRejectedValueOnce(new Error('booking service 503'));

    const res = await callWebhook(linkPaidEvent(
      { booking_id: 'BK_ORIG_1', amendment_ref: 'amend-err' },
      'BK_ORIG_1',
    ));

    expect(dlq).toHaveBeenCalledTimes(1);
    expect(String(dlq.mock.calls[0][1])).toContain('AMENDMENT_CONFIRM_FAILED');
    const posts = (axios.post as jest.Mock).mock.calls.map((c) => String(c[0]));
    expect(posts.some((u) => u.includes(UPI_COLLECTION_URL))).toBe(false);
    expect(res.statusCode).toBe(200); // ack so Razorpay stops retrying; DLQ holds the truth
  });
});

/**
 * Sprint 1 (customer item 1) — rating delivery retries.
 *
 * booking.rating_outbox.status admits only PENDING / PROCESSING / PUBLISHED /
 * DLQ. The poller used to write 'FAILED' on a bad delivery; the CHECK rejected
 * it, the throw escaped the per-row catch and every later row in the batch was
 * left in PROCESSING for good. These tests lock:
 *
 *  A. A failed delivery goes back to PENDING, never to a status the table
 *     refuses.
 *  B. A row that has used up its attempts is parked in DLQ.
 *  C. One bad row does not stop the rest of the batch.
 */

type Captured = { sql: string; params: any[] };
const captured: Captured[] = [];
let requeueFails = false;

const pool: any = {
  query: jest.fn(async (sql: any, params: any[] = []) => {
    captured.push({ sql: String(sql), params });
    if (requeueFails) throw new Error('connection reset');
    return { rows: [], rowCount: 1 };
  }),
};

jest.mock('../src/config/db', () => ({
  __esModule: true,
  default: pool,
  getDb: jest.fn(() => pool),
}));

const postMock: jest.Mock = jest.fn();
jest.mock('axios', () => ({
  __esModule: true,
  default: { post: (...a: any[]) => postMock(...a) },
}));

jest.mock('../src/repositories/outboxRepository');

import { processRatingOutbox } from '../src/services/ratingOutboxPoller';
import { OutboxRepository } from '../src/repositories/outboxRepository';

const MockOutbox = OutboxRepository as jest.Mocked<typeof OutboxRepository>;

const entry = (over: Record<string, any> = {}) => ({
  id: 'ob-1', event_id: 'rating_review-1', booking_id: 'b-1', provider_id: 'user-9',
  rating: 5, attempts: 1, status: 'PROCESSING', ...over,
});

const statusWrites = () => captured.filter((c) => /UPDATE booking\.rating_outbox SET status/.test(c.sql));

// Restored one by one: a blanket restoreAllMocks would also strip the
// implementations off the pool and getDb fakes above.
let consoleSpies: jest.SpyInstance[] = [];

beforeEach(() => {
  jest.clearAllMocks();
  captured.length = 0;
  requeueFails = false;
  consoleSpies = [
    jest.spyOn(console, 'error').mockImplementation(() => undefined),
    jest.spyOn(console, 'log').mockImplementation(() => undefined),
  ];
});

afterEach(() => {
  consoleSpies.forEach((s) => s.mockRestore());
});

describe('processRatingOutbox', () => {
  it('does nothing when the outbox is empty', async () => {
    MockOutbox.fetchPendingRatings.mockResolvedValue([] as any);
    await processRatingOutbox();
    expect(postMock).not.toHaveBeenCalled();
    expect(captured).toHaveLength(0);
  });

  it('delivers the booking id with the rating and marks the row published', async () => {
    MockOutbox.fetchPendingRatings.mockResolvedValue([entry()] as any);
    postMock.mockResolvedValue({ data: { success: true } });

    await processRatingOutbox();

    const [url, body, config] = postMock.mock.calls[0];
    expect(url).toMatch(/\/api\/internal\/provider\/submit-rating$/);
    expect(body).toEqual({ providerId: 'user-9', rating: 5, reviewId: 'ob-1', bookingId: 'b-1' });
    expect(config.headers).toHaveProperty('x-internal-service-key');
    expect(MockOutbox.markRatingPublished).toHaveBeenCalledWith('ob-1');
    expect(statusWrites()).toHaveLength(0);
  });

  it('puts a failed delivery back to PENDING, whether it threw or was refused', async () => {
    MockOutbox.fetchPendingRatings.mockResolvedValue([entry({ id: 'ob-1' }), entry({ id: 'ob-2' })] as any);
    postMock
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      .mockResolvedValueOnce({ data: { success: false } });

    await processRatingOutbox();

    expect(statusWrites().map((w) => w.params)).toEqual([['ob-1', 'PENDING'], ['ob-2', 'PENDING']]);
    expect(MockOutbox.markRatingPublished).not.toHaveBeenCalled();
  });

  it('parks a row in DLQ once its attempts are used up', async () => {
    MockOutbox.fetchPendingRatings.mockResolvedValue([
      entry({ id: 'ob-9', attempts: 9 }),
      entry({ id: 'ob-10', attempts: 10 }),
      entry({ id: 'ob-11', attempts: '11' }),
    ] as any);
    postMock.mockRejectedValue(new Error('timeout'));

    await processRatingOutbox();

    expect(statusWrites().map((w) => w.params)).toEqual([
      ['ob-9', 'PENDING'], ['ob-10', 'DLQ'], ['ob-11', 'DLQ'],
    ]);
  });

  it('never writes a status the table CHECK refuses', async () => {
    MockOutbox.fetchPendingRatings.mockResolvedValue([entry({ attempts: 3 }), entry({ id: 'ob-2', attempts: 12 })] as any);
    postMock.mockRejectedValue(new Error('boom'));

    await processRatingOutbox();

    const allowed = ['PENDING', 'PROCESSING', 'PUBLISHED', 'DLQ'];
    for (const w of statusWrites()) {
      expect(allowed).toContain(w.params[1]);
      expect(w.sql).not.toMatch(/FAILED/);
    }
  });

  it('keeps working through the batch when a requeue itself fails', async () => {
    MockOutbox.fetchPendingRatings.mockResolvedValue([entry({ id: 'ob-1' }), entry({ id: 'ob-2' })] as any);
    postMock.mockRejectedValue(new Error('down'));
    requeueFails = true;

    await expect(processRatingOutbox()).resolves.toBeUndefined();
    expect(postMock).toHaveBeenCalledTimes(2);

    // The in-flight guard is released, so the next tick runs.
    requeueFails = false;
    postMock.mockResolvedValue({ data: { success: true } });
    MockOutbox.fetchPendingRatings.mockResolvedValue([entry({ id: 'ob-3' })] as any);
    await processRatingOutbox();
    expect(MockOutbox.markRatingPublished).toHaveBeenCalledWith('ob-3');
  });
});

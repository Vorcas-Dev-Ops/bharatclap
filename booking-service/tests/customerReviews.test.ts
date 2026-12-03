/**
 * Sprint 1 (customer item 1) — rate & review contracts.
 *
 * reviewController is the only place a rating is written, so these tests lock:
 *
 *  A. THE BOOKING DECIDES, NOT THE CLIENT — provider_id/service_id taken from
 *     the booking row, so a body cannot attach a rating to somebody else.
 *  B. A FINISHED JOB — only completed/service_completed is reviewable, and a
 *     customer may hold only one review per booking.
 *  C. OWNERSHIP — create/edit/delete are limited to the owner (or an admin
 *     holding an assigned sub-role); a role string alone is not scope.
 *  D. THE AVERAGE FOLLOWS THE ROWS — a rating change or a deletion recomputes
 *     the provider average and keeps/clears booking.is_reviewed and the
 *     rating_outbox event, instead of nudging a stored total.
 */

type Captured = { sql: string; params: any[]; via: 'pool' | 'client' };
const captured: Captured[] = [];

const state = {
  booking: null as any,
  review: null as any,
  subservice: null as any,
  submittedRows: [] as any[],
  updateRow: null as any,
};

const respond = (via: 'pool' | 'client') => async (sql: any, params: any[] = []): Promise<any> => {
  const s = String(sql);
  captured.push({ sql: s, params, via });

  if (via === 'pool') {
    if (/FROM booking\.bookings/.test(s)) {
      return { rows: state.booking ? [state.booking] : [], rowCount: state.booking ? 1 : 0 };
    }
    if (/FROM catalog\.subservices/.test(s)) {
      return { rows: state.subservice ? [state.subservice] : [], rowCount: state.subservice ? 1 : 0 };
    }
    if (/^UPDATE booking\.reviews/.test(s.trim())) {
      return { rows: state.updateRow ? [state.updateRow] : [], rowCount: state.updateRow ? 1 : 0 };
    }
    if (/FROM booking\.reviews/.test(s) && /user_id = public\.try_uuid\(\$1\)/.test(s)) {
      return { rows: state.submittedRows, rowCount: state.submittedRows.length };
    }
    if (/FROM booking\.reviews/.test(s)) {
      return { rows: state.review ? [state.review] : [], rowCount: state.review ? 1 : 0 };
    }
  }
  if (/INSERT INTO booking\.reviews/.test(s)) {
    return { rows: [{ id: 'review-1', booking_id: 'b-1', provider_id: 'prov-1' }], rowCount: 1 };
  }
  return { rows: [], rowCount: 1 };
};

const client: any = { query: jest.fn(respond('client')), release: jest.fn() };
const pool: any = { connect: jest.fn(async () => client), query: jest.fn(respond('pool')) };

jest.mock('../src/config/db', () => ({
  __esModule: true,
  default: pool,
  getDb: jest.fn(() => pool),
}));

jest.mock('@bharatclap/shared', () => ({
  __esModule: true,
  withTransaction: jest.fn(async (_p: any, fn: (c: any) => Promise<any>) => fn(client)),
}));

const recomputeMock: jest.Mock = jest.fn(async () => undefined);
jest.mock('../src/utils/internalApi', () => ({
  __esModule: true,
  getUsersBatch: jest.fn(async () => [{ _id: 'user-1', name: 'C', phone: null }]),
  getCatalogBatch: jest.fn(async () => ({ services: [{ _id: 'svc-1', name: 'Cleaning' }] })),
  getProviderByUserId: jest.fn(async () => ({ _id: 'prov-1' })),
  getProvidersBatch: jest.fn(async () => []),
  recomputeProviderRating: (...a: any[]) => recomputeMock(...a),
  sendAdminNotification: jest.fn(async () => undefined),
  sendProviderNotification: jest.fn(async () => undefined),
}));

jest.mock('../src/repositories/reviewRepository');

// Imported after the fakes on purpose: the module factories above close over
// them, and ts-jest emits the requires in source order.
import * as reviewController from '../src/controllers/reviewController';
import { ReviewRepository } from '../src/repositories/reviewRepository';

const MockRepo = ReviewRepository as jest.Mocked<typeof ReviewRepository>;

const CUSTOMER = { _id: 'user-1', role: 'customer' } as any;
const OTHER = { _id: 'user-2', role: 'customer' } as any;
const ADMIN_NO_SUBROLE = { _id: 'admin-1', role: 'admin' } as any;
const ADMIN = { _id: 'admin-1', role: 'admin', admin_role: 'support_admin' } as any;

const COMPLETED = {
  id: 'b-1', user_id: 'user-1', provider_id: 'prov-1',
  subservice_id: 'sub-1', status: 'completed',
};

const sqlFor = (re: RegExp) => captured.filter((c) => re.test(c.sql));

beforeEach(() => {
  jest.clearAllMocks();
  captured.length = 0;
  state.booking = { ...COMPLETED };
  state.review = null;
  state.subservice = { id: 'sub-1', service_id: 'svc-1' };
  state.submittedRows = [];
  state.updateRow = null;
});

function makeRes() {
  const res: any = {};
  res.status = jest.fn((code: number) => { res._code = code; return res; });
  res.json = jest.fn((body: any) => { res._body = body; return res; });
  return res;
}

describe('createReview', () => {
  it('rejects a missing booking and a rating outside 1..5', async () => {
    const noBooking = makeRes();
    await reviewController.createReview({ user: CUSTOMER, body: { rating: 5 } } as any, noBooking);
    expect(noBooking._code).toBe(400);

    for (const bad of [0, 6, 4.5, 'five']) {
      const res = makeRes();
      await reviewController.createReview({ user: CUSTOMER, body: { booking_id: 'b-1', rating: bad } } as any, res);
      expect(res._code).toBe(400);
    }
    expect(client.query).not.toHaveBeenCalled();
  });

  it('rejects a comment longer than 1000 characters', async () => {
    const res = makeRes();
    await reviewController.createReview(
      { user: CUSTOMER, body: { booking_id: 'b-1', rating: 5, comment: 'x'.repeat(1001) } } as any,
      res,
    );
    expect(res._code).toBe(400);
  });

  it('404s on an unknown booking and 403s for a customer who does not own it', async () => {
    state.booking = null;
    const missing = makeRes();
    await reviewController.createReview({ user: CUSTOMER, body: { booking_id: 'b-x', rating: 5 } } as any, missing);
    expect(missing._code).toBe(404);

    state.booking = { ...COMPLETED };
    const res = makeRes();
    await reviewController.createReview({ user: OTHER, body: { booking_id: 'b-1', rating: 5 } } as any, res);
    expect(res._code).toBe(403);
    expect(client.query).not.toHaveBeenCalled();
  });

  it('refuses an unassigned admin and an unfinished job', async () => {
    const adminReq = { user: ADMIN_NO_SUBROLE, body: { booking_id: 'b-1', rating: 5 } };
    const adminRes = makeRes();
    await reviewController.createReview(adminReq as any, adminRes);
    expect(adminRes._code).toBe(403);

    state.booking = { ...COMPLETED, status: 'in_progress' };
    const res = makeRes();
    await reviewController.createReview({ user: CUSTOMER, body: { booking_id: 'b-1', rating: 5 } } as any, res);
    expect(res._code).toBe(400);
    expect(res._body.message).toMatch(/completed/);
  });

  it('409s when the booking already has a review', async () => {
    MockRepo.findByBookingId.mockResolvedValue({ id: 'review-0' } as any);
    const res = makeRes();
    await reviewController.createReview({ user: CUSTOMER, body: { booking_id: 'b-1', rating: 4 } } as any, res);
    expect(res._code).toBe(409);
    expect(client.query).not.toHaveBeenCalled();
  });

  it('writes the review from booking-owned ids, marks the job reviewed and enqueues the rating event', async () => {
    MockRepo.findByBookingId.mockResolvedValue(null as any);
    const res = makeRes();
    // The body carries a hostile provider_id/service_id; both must be ignored.
    await reviewController.createReview(
      { user: CUSTOMER, body: { booking_id: 'b-1', rating: 5, comment: 'Great', provider_id: 'prov-999', service_id: 'svc-999' } } as any,
      res,
    );

    expect(res._code).toBe(201);
    const insert = sqlFor(/INSERT INTO booking\.reviews/)[0];
    expect(insert.params).toEqual(['b-1', 'user-1', 'prov-1', 'svc-1', 'sub-1', 5, 'Great']);
    expect(sqlFor(/INSERT INTO booking\.rating_outbox/)).toHaveLength(1);
    expect(sqlFor(/UPDATE booking\.bookings SET is_reviewed = TRUE/)).toHaveLength(1);
  });

  it('enqueues the rating event with only the columns rating_outbox has', async () => {
    MockRepo.findByBookingId.mockResolvedValue(null as any);
    const res = makeRes();
    await reviewController.createReview(
      { user: CUSTOMER, body: { booking_id: 'b-1', rating: 5, comment: 'Great' } } as any,
      res,
    );

    // The table has no `review` column; naming one fails the whole request
    // with 42703, which a mocked pool cannot see.
    const outbox = sqlFor(/INSERT INTO booking\.rating_outbox/)[0];
    expect(outbox.sql).toMatch(/\(event_id, booking_id, provider_id, rating, status\)/);
    expect(outbox.sql).not.toMatch(/\breview\b/);
    expect(outbox.params).toEqual(['rating_review-1', 'b-1', 'prov-1', 5]);
  });

  it('400s when the booked subservice cannot be resolved to a service', async () => {
    MockRepo.findByBookingId.mockResolvedValue(null as any);
    state.subservice = null;
    const res = makeRes();
    await reviewController.createReview({ user: CUSTOMER, body: { booking_id: 'b-1', rating: 3 } } as any, res);
    expect(res._code).toBe(400);
    expect(client.query).not.toHaveBeenCalled();
  });
});

describe('updateReview', () => {
  const REVIEW = { id: 'review-1', user_id: 'user-1', provider_id: 'prov-1', booking_id: 'b-1', rating: 5 };

  it('404 / 403 / nothing-to-update', async () => {
    const missing = makeRes();
    await reviewController.updateReview({ user: CUSTOMER, params: { id: 'r-x' }, body: { rating: 4 } } as any, missing);
    expect(missing._code).toBe(404);

    state.review = { ...REVIEW, user_id: 'someone-else' };
    const foreign = makeRes();
    await reviewController.updateReview({ user: CUSTOMER, params: { id: 'review-1' }, body: { rating: 4 } } as any, foreign);
    expect(foreign._code).toBe(403);

    state.review = { ...REVIEW };
    const empty = makeRes();
    await reviewController.updateReview({ user: CUSTOMER, params: { id: 'review-1' }, body: {} } as any, empty);
    expect(empty._code).toBe(400);
  });

  it('rejects an out-of-range rating before writing', async () => {
    state.review = { ...REVIEW };
    const res = makeRes();
    await reviewController.updateReview({ user: CUSTOMER, params: { id: 'review-1' }, body: { rating: 9 } } as any, res);
    expect(res._code).toBe(400);
    expect(sqlFor(/UPDATE booking\.reviews/)).toHaveLength(0);
  });

  it('recomputes the provider average only when the stars changed', async () => {
    state.review = { ...REVIEW };
    state.updateRow = { ...REVIEW, rating: 2 };

    const commentOnly = makeRes();
    await reviewController.updateReview({ user: CUSTOMER, params: { id: 'review-1' }, body: { comment: 'edited' } } as any, commentOnly);
    expect(recomputeMock).not.toHaveBeenCalled();

    const withStars = makeRes();
    await reviewController.updateReview({ user: CUSTOMER, params: { id: 'review-1' }, body: { rating: 2 } } as any, withStars);
    expect(recomputeMock).toHaveBeenCalledWith('prov-1');
    const outbox = sqlFor(/UPDATE booking\.rating_outbox/);
    expect(outbox).toHaveLength(1);
    expect(outbox[0].sql).not.toMatch(/\breview\b/);
    expect(outbox[0].params).toEqual(['rating_review-1', 2]);
  });

  it('keeps a comment that was not sent and clears one that was sent empty', async () => {
    state.review = { ...REVIEW };
    state.updateRow = { ...REVIEW };

    await reviewController.updateReview({ user: CUSTOMER, params: { id: 'review-1' }, body: { rating: 4 } } as any, makeRes());
    await reviewController.updateReview({ user: CUSTOMER, params: { id: 'review-1' }, body: { comment: '' } } as any, makeRes());
    await reviewController.updateReview({ user: CUSTOMER, params: { id: 'review-1' }, body: { comment: null } } as any, makeRes());

    const writes = sqlFor(/^\s*UPDATE booking\.reviews/);
    expect(writes.map((w) => w.params)).toEqual([
      ['review-1', 4, null, false],
      ['review-1', null, null, true],
      ['review-1', null, null, true],
    ]);
  });

  it('rejects an over-long comment before writing', async () => {
    state.review = { ...REVIEW };
    const res = makeRes();
    await reviewController.updateReview(
      { user: CUSTOMER, params: { id: 'review-1' }, body: { comment: 'x'.repeat(1001) } } as any,
      res,
    );
    expect(res._code).toBe(400);
    expect(sqlFor(/^\s*UPDATE booking\.reviews/)).toHaveLength(0);
  });

  it('lets an assigned admin edit, but not an unassigned one', async () => {
    state.review = { ...REVIEW };
    state.updateRow = { ...REVIEW, comment: 'moderated' };

    const unassigned = makeRes();
    await reviewController.updateReview({ user: ADMIN_NO_SUBROLE, params: { id: 'review-1' }, body: { comment: 'moderated' } } as any, unassigned);
    expect(unassigned._code).toBe(403);

    const assigned = makeRes();
    await reviewController.updateReview({ user: ADMIN, params: { id: 'review-1' }, body: { comment: 'moderated' } } as any, assigned);
    expect(assigned._body.rating).toBe(5);
  });
});

describe('deleteReview', () => {
  const REVIEW = { id: 'review-1', user_id: 'user-1', provider_id: 'prov-1', booking_id: 'b-1' };

  it('is ownership-checked', async () => {
    state.review = null;
    const missing = makeRes();
    await reviewController.deleteReview({ user: CUSTOMER, params: { id: 'r-x' } } as any, missing);
    expect(missing._code).toBe(404);

    state.review = { ...REVIEW, user_id: 'someone-else' };
    const foreign = makeRes();
    await reviewController.deleteReview({ user: CUSTOMER, params: { id: 'review-1' } } as any, foreign);
    expect(foreign._code).toBe(403);
    expect(client.query).not.toHaveBeenCalled();
  });

  it('clears the rating event and makes the job reviewable again', async () => {
    state.review = { ...REVIEW };
    const res = makeRes();
    await reviewController.deleteReview({ user: CUSTOMER, params: { id: 'review-1' } } as any, res);

    expect(res._body.message).toBe('Review deleted');
    expect(sqlFor(/DELETE FROM booking\.reviews/)).toHaveLength(1);
    expect(sqlFor(/UPDATE booking\.bookings SET is_reviewed = FALSE/)).toHaveLength(1);
    expect(sqlFor(/DELETE FROM booking\.rating_outbox/)).toHaveLength(1);
    expect(recomputeMock).toHaveBeenCalledWith('prov-1');
  });

  it('lets an assigned admin or super_admin delete, but not an unassigned one', async () => {
    state.review = { ...REVIEW };

    const unassigned = makeRes();
    await reviewController.deleteReview({ user: ADMIN_NO_SUBROLE, params: { id: 'review-1' } } as any, unassigned);
    expect(unassigned._code).toBe(403);
    expect(client.query).not.toHaveBeenCalled();
    expect(recomputeMock).not.toHaveBeenCalled();

    for (const user of [ADMIN, { _id: 'admin-2', role: 'super_admin', admin_role: 'super_admin' }]) {
      const res = makeRes();
      await reviewController.deleteReview({ user, params: { id: 'review-1' } } as any, res);
      expect(res._body.message).toBe('Review deleted');
    }
  });
});

describe('getProviderReviews', () => {
  it('clamps the public page size and accepts a user id or a provider profile id', async () => {
    state.review = { id: 'review-1', user_id: 'user-1', provider_id: 'prov-1', service_id: 'svc-1' };
    const res = makeRes();
    await reviewController.getProviderReviews(
      { params: { providerId: 'prov-doc-1' }, query: { page: '3', limit: '100000' } } as any,
      res,
    );

    const list = sqlFor(/FROM booking\.reviews/)[0];
    expect(list.params).toEqual(['prov-doc-1', 50, 100]);
    // bookings.provider_id (and so reviews.provider_id) is the auth user id,
    // so a profile id has to be resolved through provider.providers.
    expect(list.sql).toMatch(/SELECT user_id FROM provider\.providers/);
    expect(res._body).toHaveLength(1);
  });

  it('falls back to sane paging on junk input', async () => {
    const res = makeRes();
    await reviewController.getProviderReviews(
      { params: { providerId: 'prov-1' }, query: { page: '-4', limit: 'abc' } } as any,
      res,
    );
    expect(sqlFor(/FROM booking\.reviews/)[0].params).toEqual(['prov-1', 20, 0]);
  });
});

describe('getMySubmittedReviews', () => {
  it('pages the caller\'s own reviews and clamps the limit', async () => {
    state.submittedRows = [{ id: 'review-1', user_id: 'user-1', provider_id: 'prov-1' }];
    const res = makeRes();
    await reviewController.getMySubmittedReviews({ user: CUSTOMER, query: { page: '2', limit: '5000' } } as any, res);

    const list = sqlFor(/FROM booking\.reviews/)[0];
    expect(list.params).toEqual(['user-1', 50, 50]);
    expect(res._body.reviews).toHaveLength(1);
    expect(res._body.has_more).toBe(false);
  });
});

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { RefundRepository } = require('../src/repositories/refundRepository');
const { getMyBookingRefunds } = require('../src/controllers/customerRefundController');

const response = () => ({
  statusCode: 0,
  payload: null,
  req: {},
  getHeader() { return null; },
  status(code) { this.statusCode = code; return this; },
  json(data) { this.payload = data; return this; },
});

const originalOwnership = RefundRepository.bookingBelongsToCustomer;
const originalPage = RefundRepository.findCustomerRefundsPage;

afterEach(() => {
  RefundRepository.bookingBelongsToCustomer = originalOwnership;
  RefundRepository.findCustomerRefundsPage = originalPage;
});

test('customer refund read requires authentication', async () => {
  let ownershipCalled = false;
  RefundRepository.bookingBelongsToCustomer = async () => { ownershipCalled = true; return true; };
  const res = response();
  await getMyBookingRefunds({ params: { bookingId: 'BK-1' }, query: {} }, res);
  assert.equal(res.statusCode, 401);
  assert.equal(ownershipCalled, false);
});

test('another customer cannot discover a booking through refund status', async () => {
  let pageCalled = false;
  RefundRepository.bookingBelongsToCustomer = async () => false;
  RefundRepository.findCustomerRefundsPage = async () => { pageCalled = true; return { refunds: [], total: 0 }; };
  const res = response();
  await getMyBookingRefunds({ user: { _id: 'customer-2' }, params: { bookingId: 'BK-1' }, query: {} }, res);
  assert.equal(res.statusCode, 404);
  assert.equal(pageCalled, false);
});

test('returns server refund values with pagination and no gateway internals', async () => {
  RefundRepository.bookingBelongsToCustomer = async (ref, customer) => {
    assert.equal(ref, 'BK-1');
    assert.equal(customer, 'customer-1');
    return true;
  };
  RefundRepository.findCustomerRefundsPage = async (_ref, _customer, limit, offset) => {
    assert.equal(limit, 20);
    assert.equal(offset, 0);
    return {
      total: 1,
      refunds: [{
        id: 'refund-1',
        booking_id: 'booking-uuid',
        booking_reference: 'BK-1',
        refund_amount: '125.50',
        refund_type: 'partial',
        currency: 'INR',
        reason: 'CUSTOMER_CANCELLATION',
        status: 'PROCESSING',
        gateway_refund_id: 'rfnd_1',
        gateway_response: { secret: 'must-not-leak' },
        processed_at: null,
        created_at: new Date('2026-01-01T00:00:00Z'),
        updated_at: new Date('2026-01-02T00:00:00Z'),
      }],
    };
  };
  const res = response();
  await getMyBookingRefunds({ user: { _id: 'customer-1' }, params: { bookingId: 'BK-1' }, query: {} }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.data.total, 1);
  assert.equal(res.payload.data.pages, 1);
  assert.equal(res.payload.data.refunds[0].refund_amount, 125.5);
  assert.equal(res.payload.data.refunds[0].status, 'PROCESSING');
  assert.equal('gateway_response' in res.payload.data.refunds[0], false);
});

test('caps page size at 100', async () => {
  RefundRepository.bookingBelongsToCustomer = async () => true;
  RefundRepository.findCustomerRefundsPage = async (_ref, _customer, limit, offset) => {
    assert.equal(limit, 100);
    assert.equal(offset, 100);
    return { refunds: [], total: 0 };
  };
  const res = response();
  await getMyBookingRefunds({
    user: { _id: 'customer-1' },
    params: { bookingId: 'BK-1' },
    query: { page: '2', limit: '500' },
  }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.payload.data.refunds, []);
});

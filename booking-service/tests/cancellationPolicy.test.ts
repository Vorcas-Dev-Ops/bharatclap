/**
 * Public cancellation-policy endpoint tests (refund-policy page).
 * GET /api/bookings/cancellation-policy must mirror the ACTIVE grace policy
 * row the cancel endpoint prices from, and must never invent numbers when no
 * policy is effective (fail-closed -> available:false).
 */
import { getCancellationPolicy } from '../src/controllers/customerCancellationController';
import { GracePolicyRepository } from '../src/repositories/gracePolicyRepository';

// Keep the real error class identity (the controller does instanceof checks),
// mock only the repository query surface.
jest.mock('../src/repositories/gracePolicyRepository', () => {
  class GracePolicyUnavailableError extends Error {
    code = 'GRACE_POLICY_UNAVAILABLE';
  }
  return {
    GracePolicyUnavailableError,
    GracePolicyRepository: { getActivePolicy: jest.fn() },
    resolveCancellationFee: jest.fn(),
    resolveModifyFee: jest.fn(),
  };
});
jest.mock('../src/config/db', () => {
  const pool = { query: jest.fn(async () => ({ rows: [], rowCount: 0 })) };
  return { __esModule: true, default: pool, getDb: jest.fn(() => pool), __pool: pool };
});
jest.mock('../src/repositories/bookingRepository', () => ({ BookingRepository: {} }));
jest.mock('../src/repositories/bookingAmendmentRepository', () => ({ BookingAmendmentRepository: {} }));
jest.mock('../src/utils/internalApi', () => ({
  triggerRefundEvaluationInternal: jest.fn(),
  sendNotification: jest.fn(),
  sendProviderNotification: jest.fn(),
}));
jest.mock('../src/utils/maskingLifecycleHooks', () => ({ onBookingCancelled: jest.fn() }));
jest.mock('../src/services/slotHoldService', () => ({ SlotHoldService: {} }));
jest.mock('axios', () => ({ default: { post: jest.fn() }, post: jest.fn() }));

const MockPolicy = GracePolicyRepository as jest.Mocked<typeof GracePolicyRepository>;

function makeRes() {
  const res: any = {};
  res.status = jest.fn((code: number) => {
    res._code = code;
    return res;
  });
  res.json = jest.fn((body: any) => {
    res._body = body;
    return res;
  });
  return res;
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('getCancellationPolicy (public)', () => {
  it('mirrors the active grace policy row so published numbers match enforcement', async () => {
    MockPolicy.getActivePolicy.mockResolvedValue({
      id: 'gp-1',
      free_cancel_minutes: 3,
      cancel_fee: 99,
      free_modify_minutes: 5,
      modify_fee: 49,
      policy_version: 1,
      effective_at: '2026-11-24T07:06:18.031Z',
    } as any);
    const res = makeRes();
    await getCancellationPolicy({} as any, res);

    expect(res._code).toBeUndefined(); // plain 200 json
    expect(res._body).toMatchObject({
      available: true,
      policy_version: 1,
      free_cancel_minutes: 3,
      cancel_fee: 99,
      free_modify_minutes: 5,
      modify_fee: 49,
    });
    // DISPATCH_TIMEOUT_MINUTES unset in the test env -> production default 30.
    expect(res._body.dispatch_timeout_minutes).toBe(30);
  });

  it('honours DISPATCH_TIMEOUT_MINUTES from the environment', async () => {
    const prev = process.env.DISPATCH_TIMEOUT_MINUTES;
    process.env.DISPATCH_TIMEOUT_MINUTES = '45';
    MockPolicy.getActivePolicy.mockResolvedValue({
      id: 'gp-2', free_cancel_minutes: 3, cancel_fee: 99,
      free_modify_minutes: 5, modify_fee: 49, policy_version: 2, effective_at: '',
    } as any);
    const res = makeRes();
    await getCancellationPolicy({} as any, res);
    expect(res._body.dispatch_timeout_minutes).toBe(45);
    if (prev === undefined) delete process.env.DISPATCH_TIMEOUT_MINUTES;
    else process.env.DISPATCH_TIMEOUT_MINUTES = prev;
  });

  it('reports available:false (never invented numbers) when no policy is effective', async () => {
    const { GracePolicyUnavailableError } = require('../src/repositories/gracePolicyRepository');
    MockPolicy.getActivePolicy.mockRejectedValue(new GracePolicyUnavailableError());
    const res = makeRes();
    await getCancellationPolicy({} as any, res);
    expect(res._code).toBeUndefined();
    expect(res._body).toEqual({ available: false });
  });

  it('returns 500 on unexpected repository failures', async () => {
    MockPolicy.getActivePolicy.mockRejectedValue(new Error('db down'));
    const res = makeRes();
    await getCancellationPolicy({} as any, res);
    expect(res._code).toBe(500);
  });
});

import { normalizeE164, maskPhone } from '../src/modules/masking/masking.validators';
import { MockProvider } from '../src/modules/masking/providers/mock.provider';
import * as maskingService from '../src/modules/masking/masking.service';
import * as repo from '../src/modules/masking/masking.repository';
import * as cache from '../src/modules/masking/masking.cache';

// Mock DB calls for isolated unit tests
jest.mock('../src/modules/masking/masking.repository');
jest.mock('../src/modules/masking/masking.cache');
jest.mock('../src/config/redis', () => ({
  __esModule: true,
  default: {
    incr: jest.fn().mockResolvedValue(1),
    expire: jest.fn().mockResolvedValue(1),
    eval: jest.fn().mockResolvedValue(1),
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn().mockResolvedValue('OK'),
    del: jest.fn().mockResolvedValue(1),
  },
}));
jest.mock('../src/config/db', () => {
  const client = { query: jest.fn(async () => ({ rows: [], rowCount: 0 })) };
  const pool = {
    connect: jest.fn(async () => client),
    query: jest.fn(async () => ({ rows: [], rowCount: 0 })),
    release: jest.fn(),
  };
  return { __esModule: true, default: pool, getDb: jest.fn(() => pool), __pool: pool };
});

// resetAllMocks blank the factory impl above, so restore it per test
const getDbMock = require('../src/config/db').getDb;
const dbPool = require('../src/config/db').__pool;

const CUSTOMER_ID = 'user-cust-1';
const PROVIDER_ID = 'user-prov-1';
const CUST_PHONE = '+919876543210';
const PROV_PHONE = '+919123456789';

function mockBookingAndParties() {
  (repo.resolveCanonicalBookingId as jest.Mock).mockResolvedValue('b-123');
  (repo.getBookingParties as jest.Mock).mockResolvedValue({ user_id: CUSTOMER_ID, provider_id: PROVIDER_ID });
}

function mockLiveSession(overrides: Record<string, any> = {}) {
  (repo.findLiveSessionByBooking as jest.Mock).mockResolvedValue({
    id: 'sess-1',
    booking_id: 'b-123',
    customer_phone: CUST_PHONE,
    provider_phone: PROV_PHONE,
    status: 'active',
    valid_until: new Date(Date.now() + 3600000),
    blocked: false,
    ...overrides,
  });
}

function mockOpenSessionInserts() {
  (repo.getUserPhone as jest.Mock).mockResolvedValue(CUST_PHONE);
  (repo.getProviderPhone as jest.Mock).mockResolvedValue(PROV_PHONE);
  (repo.allocateVirtualNumber as jest.Mock).mockResolvedValue(null);
  (repo.insertSessionInTx as jest.Mock).mockImplementation(async (_client: any, params: any) => ({
    id: 'sess-1',
    booking_id: params.bookingId,
    customer_phone: params.customerPhone,
    provider_phone: params.providerPhone,
    status: 'active',
    blocked: false,
    record_calls: false,
    virtual_number_id: params.virtualNumberId,
    valid_until: params.validUntil,
  }));
}

describe('Number Masking Unit Tests', () => {
  let mockProvider: MockProvider;

  beforeEach(() => {
    // resetAllMocks clears auto-mock return-value queues (clearAllMocks does
    // not), so each test starts from a clean slate and we re-apply defaults
    jest.resetAllMocks();
    getDbMock.mockImplementation(() => dbPool);
    (dbPool.connect as jest.Mock).mockImplementation(async () => ({
      query: jest.fn(async () => ({ rows: [], rowCount: 0 })),
      release: jest.fn(),
    }));
    (cache.routeTtlSec as jest.Mock).mockImplementation(
      (validUntil: any, now = Date.now()) => Math.max(0, Math.floor((new Date(validUntil).getTime() - now) / 1000)),
    );
    (cache.getCachedRoute as jest.Mock).mockResolvedValue(null);
    (cache.getSessionGuard as jest.Mock).mockResolvedValue(null);
    (cache.checkAndIncrementC2CRateLimit as jest.Mock).mockResolvedValue({ allowed: true, current: 1 });
    (repo.findLiveSessionByBooking as jest.Mock).mockResolvedValue(null);
    mockProvider = new MockProvider();
    maskingService.setProvider(mockProvider);
    mockBookingAndParties();
  });

  // ─── 1. Phone Normalization & Masking ────────────────────────────────────

  describe('Phone Utility & Masking Privacy', () => {
    it('normalizes 10-digit Indian numbers to E.164 (+91)', () => {
      expect(normalizeE164('9876543210')).toBe('+919876543210');
      expect(normalizeE164('+919876543210')).toBe('+919876543210');
      expect(normalizeE164('919876543210')).toBe('+919876543210');
      expect(normalizeE164(' 09876543210 ')).toBe('+919876543210');
    });

    it('rejects invalid or incomplete phone numbers', () => {
      expect(normalizeE164('12345')).toBe('');
      expect(normalizeE164('')).toBe('');
      expect(normalizeE164(null)).toBe('');
    });

    it('enforces the ITU-T E.164 15-digit maximum', () => {
      expect(normalizeE164('+919876543210123456789')).toBe('');
      expect(normalizeE164('+12184329762')).toBe('+12184329762');
    });

    it('masks phone numbers ensuring NO subscriber digits leak', () => {
      const masked = maskPhone(CUST_PHONE);
      expect(masked).toBe('+91••••••••••');
      expect(masked).not.toContain('8765432');
      expect(masked).not.toContain('3210');
    });

    it('never leaks raw phone numbers in formatted log strings', () => {
      const raw = CUST_PHONE;
      const logString = `Session opened for ${maskPhone(raw)}`;
      expect(logString).not.toContain('9876543210');
      expect(logString).toContain('••••••');
    });
  });

  // ─── 2. Session Lifecycle: Open & Cancel ──────────────────────────────────

  describe('Session Open & Cancel', () => {
    it('opens a session when booking and parties are valid', async () => {
      (repo.findLiveSessionByBooking as jest.Mock).mockResolvedValue(null);
      (repo.getBookingForMasking as jest.Mock).mockResolvedValue({
        id: 'b-123',
        booking_id: 'BK123',
        user_id: CUSTOMER_ID,
        provider_id: PROVIDER_ID,
        status: 'accepted',
        scheduled_end: new Date(Date.now() + 3600000),
      });
      mockOpenSessionInserts();

      const result = await maskingService.openSession('BK123');
      expect(result.created).toBe(true);
      expect(result.session.id).toBe('sess-1');
      // display code was canonicalized to the uuid before insert
      expect(repo.insertSessionInTx).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ bookingId: 'b-123' })
      );
    });

    it('is idempotent: returns existing live session without creating another', async () => {
      const existingSession = { id: 'sess-existing', booking_id: 'b-123', status: 'active' };
      (repo.findLiveSessionByBooking as jest.Mock).mockResolvedValue(existingSession);

      const result = await maskingService.openSession('b-123');
      expect(result.created).toBe(false);
      expect(result.session.id).toBe('sess-existing');
      expect(repo.insertSessionInTx).not.toHaveBeenCalled();
    });

    it('returns the winner session (not a raw 23505) when a concurrent open races it', async () => {
      (repo.findLiveSessionByBooking as jest.Mock)
        .mockResolvedValueOnce(null) // pre-check: no live session
        .mockResolvedValueOnce({ id: 'sess-winner', status: 'active' }); // post-conflict re-read
      (repo.getBookingForMasking as jest.Mock).mockResolvedValue({
        id: 'b-123', user_id: CUSTOMER_ID, provider_id: PROVIDER_ID,
        status: 'accepted', scheduled_end: new Date(Date.now() + 3600000),
      });
      mockOpenSessionInserts();
      (repo.insertSessionInTx as jest.Mock).mockRejectedValue(Object.assign(new Error('duplicate key'), { code: '23505' }));

      const result = await maskingService.openSession('b-123');
      expect(result.created).toBe(false);
      expect(result.session.id).toBe('sess-winner');
    });

    it('rejects unknown booking ids with a clean 404 (no Postgres uuid error)', async () => {
      (repo.resolveCanonicalBookingId as jest.Mock).mockResolvedValue(null);

      await expect(maskingService.openSession('NOT_A_BOOKING')).rejects.toMatchObject({ statusCode: 404 });
      expect(repo.findLiveSessionByBooking).not.toHaveBeenCalled();
    });

    it('cancels active sessions on cancellation or reassignment', async () => {
      mockLiveSession({ virtual_number: '+918047359999' });
      (repo.cancelSessionsByBooking as jest.Mock).mockResolvedValue(1);

      const count = await maskingService.cancelSession('BK123');
      expect(count).toBe(1);
      expect(repo.cancelSessionsByBooking).toHaveBeenCalledWith('b-123');
      expect(cache.deleteCachedRoute).toHaveBeenCalledWith('+918047359999', CUST_PHONE);
      expect(cache.deleteSessionGuard).toHaveBeenCalledWith('sess-1');
    });
  });

  // ─── 3. Authorization & Stranger Rejection ────────────────────────────────

  describe('Authorization Guards', () => {
    it('denies call initiation if user is not a booking party (derived from booking row)', async () => {
      mockLiveSession();
      (repo.getBookingParties as jest.Mock).mockResolvedValue({ user_id: CUSTOMER_ID, provider_id: PROVIDER_ID });
      (repo.getUserPhone as jest.Mock).mockResolvedValue('+919999999999');

      await expect(maskingService.clickToCall('b-123', 'stranger-id')).rejects.toMatchObject({
        statusCode: 403,
      });
      // Phone equality alone must not authorize a caller
      expect(mockProvider.calls).toHaveLength(0);
    });

    it('authorizes the assigned provider by user id, not just by phone', async () => {
      mockLiveSession();
      (repo.getUserPhone as jest.Mock).mockResolvedValue(PROV_PHONE);
      (repo.upsertCallLog as jest.Mock).mockResolvedValue({ id: 'log-1' });

      const result = await maskingService.clickToCall('b-123', PROVIDER_ID);
      expect(result.status).toBe('calling');
      expect(mockProvider.lastClickToCall?.toPhone).toBe(CUST_PHONE);
    });

    it('returns identical generic responses (no state oracle) when unavailable', async () => {
      (repo.findLiveSessionByBooking as jest.Mock).mockResolvedValue(null);
      const a = await maskingService.getMaskingInfo('b-123', CUSTOMER_ID);
      mockLiveSession({ blocked: true });
      const b = await maskingService.getMaskingInfo('b-123', CUSTOMER_ID);
      mockLiveSession({ valid_until: new Date(Date.now() - 3600000) });
      const c = await maskingService.getMaskingInfo('b-123', CUSTOMER_ID);
      expect(a).toEqual({ available: false });
      expect(b).toEqual({ available: false });
      expect(c).toEqual({ available: false });
    });

    it('blocks calls if session is marked as blocked by admin', async () => {
      mockLiveSession({ blocked: true });
      (repo.getUserPhone as jest.Mock).mockResolvedValue(CUST_PHONE);

      await expect(maskingService.clickToCall('b-123', CUSTOMER_ID)).rejects.toThrow(
        /blocked by support/
      );
    });

    it('rejects call initiation if session is expired', async () => {
      mockLiveSession({ valid_until: new Date(Date.now() - 3600000) });
      (repo.getUserPhone as jest.Mock).mockResolvedValue(CUST_PHONE);

      await expect(maskingService.clickToCall('b-123', CUSTOMER_ID)).rejects.toThrow(
        /expired/
      );
    });
  });

  // ─── 4. Rate Limiting ─────────────────────────────────────────────────────

  describe('Rate Limiting', () => {
    it('enforces hourly click-to-call attempt limits', async () => {
      mockLiveSession();
      (repo.getUserPhone as jest.Mock).mockResolvedValue(CUST_PHONE);
      (cache.checkAndIncrementC2CRateLimit as jest.Mock).mockResolvedValue({
        allowed: false,
        current: 7,
      });

      await expect(maskingService.clickToCall('b-123', CUSTOMER_ID)).rejects.toThrow(
        /Call rate limit exceeded/
      );
    });

    it('refunds the quota slot when the vendor call fails', async () => {
      mockLiveSession();
      (repo.getUserPhone as jest.Mock).mockResolvedValue(CUST_PHONE);
      const failingProvider = {
        ...mockProvider,
        clickToCall: jest.fn().mockRejectedValue(new Error('vendor down')),
      };
      maskingService.setProvider(failingProvider as any);

      await expect(maskingService.clickToCall('b-123', CUSTOMER_ID)).rejects.toMatchObject({ statusCode: 502 });
      expect(cache.decrementC2CRateLimit).toHaveBeenCalledWith('sess-1', CUSTOMER_ID);
    });
  });

  // ─── 5. Webhook Authentication (fail closed) ──────────────────────────────

  describe('Webhook Authentication', () => {
    const originalEnv = process.env.NODE_ENV;
    afterEach(() => {
      process.env.NODE_ENV = originalEnv;
      delete process.env.TELEPHONY_WEBHOOK_SECRET;
    });

    it('rejects unsigned webhooks in production when the secret is missing (fail closed)', async () => {
      process.env.NODE_ENV = 'production';
      delete process.env.TELEPHONY_WEBHOOK_SECRET;

      await expect(
        maskingService.handleIncomingCall({ body: { From: CUST_PHONE, To: '+918047359999' }, headers: {}, query: {} })
      ).rejects.toMatchObject({ statusCode: 503 });
    });

    it('rejects a wrong webhook token with 401', async () => {
      process.env.NODE_ENV = 'production';
      process.env.TELEPHONY_WEBHOOK_SECRET = 's3cret-value';

      await expect(
        maskingService.handleCallStatus({
          body: { CallSid: 'X1', From: CUST_PHONE, Status: 'completed' },
          headers: { 'x-webhook-secret': 'wrong-token-here' },
          query: {},
        })
      ).rejects.toMatchObject({ statusCode: 401 });
      expect(repo.upsertCallLog).not.toHaveBeenCalled();
    });

    it('accepts a correct x-webhook-secret header', async () => {
      process.env.NODE_ENV = 'production';
      process.env.TELEPHONY_WEBHOOK_SECRET = 's3cret-value';
      (repo.upsertCallLog as jest.Mock).mockResolvedValue({ id: 'log-1' });

      await maskingService.handleCallStatus({
        body: { CallSid: 'X2', From: CUST_PHONE, Status: 'completed', Duration: '10' },
        headers: { 'x-webhook-secret': 's3cret-value' },
        query: {},
      });
      expect(repo.upsertCallLog).toHaveBeenCalledTimes(1);
    });
  });

  // ─── 6. Webhook Idempotency, CDR & PII Handling ───────────────────────────

  describe('Webhook Idempotency & CDR', () => {
    it('upserts call logs idempotently by vendor_call_id and strips phone PII from raw_payload', async () => {
      const cdrReq = {
        headers: {},
        query: {},
        body: {
          CallSid: 'EXOTEL_CALL_9999',
          From: CUST_PHONE,
          To: PROV_PHONE,
          Status: 'completed',
          Duration: '45',
          CustomField: 'sess-1',
          RecordingUrl: 'https://cdn.example/rec/9999.mp3',
        },
      };

      (repo.upsertCallLog as jest.Mock).mockResolvedValue({
        id: 'log-1',
        vendor_call_id: 'EXOTEL_CALL_9999',
        call_status: 'completed',
      });

      await maskingService.handleCallStatus(cdrReq);
      expect(repo.upsertCallLog).toHaveBeenCalledTimes(1);
      const arg = (repo.upsertCallLog as jest.Mock).mock.calls[0][0];
      expect(arg.vendorCallId).toBe('EXOTEL_CALL_9999');
      expect(arg.caller).toBe(CUST_PHONE);
      // raw_payload keeps non-PII fields but never the From/To numbers
      expect(arg.rawPayload.RecordingUrl).toBeDefined();
      expect(arg.rawPayload.From).toBeUndefined();
      expect(arg.rawPayload.To).toBeUndefined();
      // stale guard dropped so dial-in revalidates against DB
      expect(cache.deleteSessionGuard).toHaveBeenCalledWith('sess-1');
    });

    it('rejects unnormalizable caller numbers instead of storing raw values', async () => {
      await expect(
        maskingService.handleCallStatus({
          headers: {},
          query: {},
          body: { CallSid: 'X3', From: 'not-a-phone-at-all', Status: 'completed' },
        })
      ).rejects.toMatchObject({ statusCode: 400 });
      expect(repo.upsertCallLog).not.toHaveBeenCalled();
    });

    it('rejects unknown caller on dial-in webhook and returns safe reply', async () => {
      (repo.dbLookupRoute as jest.Mock).mockResolvedValue(null);
      (repo.upsertCallLog as jest.Mock).mockResolvedValue({ id: 'log-rej' });

      const incomingReq = {
        headers: {},
        query: {},
        body: {
          From: '+919999999999',
          To: '+918047359999',
          CallSid: 'DIALIN_UNKNOWN_1',
        },
      };

      const reply = await maskingService.handleIncomingCall(incomingReq);
      expect(reply).toBeDefined();
      expect(repo.upsertCallLog).toHaveBeenCalledWith(
        expect.objectContaining({
          callStatus: 'rejected',
          direction: 'dial_in',
        })
      );
    });

    it('refuses to dial on a Redis cache hit whose session was blocked meanwhile', async () => {
      (cache.getCachedRoute as jest.Mock).mockResolvedValue({
        session_id: 'sess-1',
        dest_phone: PROV_PHONE,
        record_calls: false,
        valid_until: new Date(Date.now() + 3600000),
      });
      (cache.getSessionGuard as jest.Mock).mockResolvedValue({
        blocked: true,
        status: 'active',
        validUntil: new Date(Date.now() + 3600000).toISOString(),
      });
      (repo.upsertCallLog as jest.Mock).mockResolvedValue({ id: 'log-rej' });

      const reply = await maskingService.handleIncomingCall({
        headers: {},
        query: {},
        body: { From: CUST_PHONE, To: '+918047359999', CallSid: 'DIALIN_BLOCKED_1' },
      });

      const parsed = JSON.parse(reply.body);
      expect(parsed.destination).toBe(''); // nobody dialed
      expect(cache.deleteCachedRoute).toHaveBeenCalledWith('+918047359999', CUST_PHONE);
    });
  });

  // ─── 7. Number-pool cooling / release (gap vs. masking guide s6.4 / s9) ───

  describe('Virtual number cooling on release', () => {
    it('stamps released_at on the virtual number when a session is cancelled', async () => {
      mockLiveSession({ virtual_number: '+918047359999', virtual_number_id: 'vn-1' });
      (repo.cancelSessionsByBooking as jest.Mock).mockResolvedValue(1);
      (repo.releaseVirtualNumber as jest.Mock).mockResolvedValue(undefined);

      await maskingService.cancelSession('BK123');
      expect(repo.releaseVirtualNumber).toHaveBeenCalledWith('vn-1');
    });

    it('stamps released_at when the scheduler closes an expired session', async () => {
      (repo.updateSessionStatus as jest.Mock).mockResolvedValue(undefined);
      (repo.releaseVirtualNumber as jest.Mock).mockResolvedValue(undefined);

      await maskingService.closeSession(
        { id: 'sess-1', virtual_number_id: 'vn-2', virtual_number: '+918047359999', customer_phone: CUST_PHONE, provider_phone: PROV_PHONE },
        'closed',
      );
      expect(repo.updateSessionStatus).toHaveBeenCalledWith('sess-1', 'closed', expect.any(Date));
      expect(repo.releaseVirtualNumber).toHaveBeenCalledWith('vn-2');
    });

    it('does not release a number for click-to-call-only sessions (no virtual_number_id)', async () => {
      (repo.updateSessionStatus as jest.Mock).mockResolvedValue(undefined);

      await maskingService.closeSession(
        { id: 'sess-3', virtual_number_id: null, customer_phone: CUST_PHONE, provider_phone: PROV_PHONE },
        'cancelled',
      );
      expect(repo.releaseVirtualNumber).not.toHaveBeenCalled();
    });
  });

  // ─── 8. Route TTL helper (cooling-adjacent cache bound) ───────────────────

  describe('Route cache TTL', () => {
    it('caches DB-resolved routes with a TTL bounded by valid_until', async () => {
      (repo.dbLookupRoute as jest.Mock).mockResolvedValue({
        session_id: 'sess-1',
        dest_phone: PROV_PHONE,
        record_calls: false,
        valid_until: new Date(Date.now() + 60000), // 1 min remaining
      });
      (repo.findSessionById as jest.Mock).mockResolvedValue({
        id: 'sess-1',
        customer_phone: CUST_PHONE,
        provider_phone: PROV_PHONE,
        blocked: false,
        status: 'active',
        valid_until: new Date(Date.now() + 60000),
      });

      await maskingService.handleIncomingCall({
        headers: {},
        query: {},
        body: { From: CUST_PHONE, To: '+918047359999', CallSid: 'DIALIN_OK_1' },
      });

      // setCachedRoute(vn, caller, route, ttlSeconds)
      const ttl = (cache.setCachedRoute as jest.Mock).mock.calls[0][3];
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(60);
    });
  });
});

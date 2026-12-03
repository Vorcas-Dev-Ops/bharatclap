/**
 * ADMIN ACCOUNT LIFECYCLE — revocation across services.
 *
 * Every service's `protect` must resolve authorization state from the LIVE
 * record, never from token claims, and must fail closed in each of these
 * states: expired, revoked (token_version bump), inactive/blocked, deleted,
 * downgraded (sub-role removed) and unassigned (never had a sub-role).
 *
 * Each service's live-state source is mocked at its module boundary:
 *   booking       -> cache (miss) + axios GET /api/users/me
 *   payment       -> utils/internalApi.getUserAuthState
 *   refund        -> utils/internalApi.getUserAuthState
 *   notification  -> utils/internalApi.getUserAuthState
 */
import jwt from 'jsonwebtoken';

const SECRET = 'lifecycle-test-secret';
process.env.JWT_SECRET = SECRET;
process.env.INTERNAL_SERVICE_KEY = 'test-internal-key';

jest.mock('axios', () => ({ __esModule: true, default: { get: jest.fn(), post: jest.fn() } }));
jest.mock('../src/config/redis', () => ({
  getCache: jest.fn(async () => null),
  setCache: jest.fn(async () => undefined),
}));
jest.mock('../../payment-service/src/utils/internalApi', () => ({ getUserAuthState: jest.fn() }));
jest.mock('../../refund-service/src/utils/internalApi', () => ({ getUserAuthState: jest.fn() }));
jest.mock('../../notification-service/src/utils/internalApi', () => ({ getUserAuthState: jest.fn() }));

import axios from 'axios';
import { getCache } from '../src/config/redis';
import * as paymentApi from '../../payment-service/src/utils/internalApi';
import * as refundApi from '../../refund-service/src/utils/internalApi';
import * as notificationApi from '../../notification-service/src/utils/internalApi';

import { protect as bookingProtect, admin as bookingAdmin } from '../src/middleware/authMiddleware';
import { protect as paymentProtect, admin as paymentAdmin } from '../../payment-service/src/middleware/authMiddleware';
import { protect as refundProtect, admin as refundAdmin } from '../../refund-service/src/middleware/authMiddleware';
import { protect as notificationProtect, admin as notificationAdmin } from '../../notification-service/src/middleware/authMiddleware';

type Protect = (req: any, res: any, next: any) => Promise<void> | void;
type Gate = (req: any, res: any, next: any) => void;

interface Service {
  name: string;
  protect: Protect;
  admin: Gate;
  setLive: (live: any) => void;
}

const live = (overrides: Record<string, any> = {}) => ({
  _id: 'adm_1',
  id: 'adm_1',
  role: 'admin',
  admin_role: 'finance_admin',
  status: 'active',
  isDeleted: false,
  token_version: 3,
  permissions: ['FINANCE_VIEW'],
  name: 'Test Admin',
  ...overrides,
});

const SERVICES: Service[] = [
  {
    name: 'booking-service',
    protect: bookingProtect,
    admin: bookingAdmin,
    setLive: (u) => {
      (getCache as jest.Mock).mockResolvedValue(null);
      (axios.get as jest.Mock).mockResolvedValue({ data: u });
    },
  },
  {
    name: 'payment-service',
    protect: paymentProtect,
    admin: paymentAdmin,
    setLive: (u) => (paymentApi.getUserAuthState as jest.Mock).mockResolvedValue(u),
  },
  {
    name: 'refund-service',
    protect: refundProtect,
    admin: refundAdmin,
    setLive: (u) => (refundApi.getUserAuthState as jest.Mock).mockResolvedValue(u),
  },
  {
    name: 'notification-service',
    protect: notificationProtect,
    admin: notificationAdmin,
    setLive: (u) => (notificationApi.getUserAuthState as jest.Mock).mockResolvedValue(u),
  },
];

const call = async (mw: Protect, token?: string) => {
  const req: any = { headers: token ? { authorization: `Bearer ${token}` } : {}, user: undefined };
  let status = 0;
  let body: any = null;
  let nextCalled = false;
  const res: any = {
    status(code: number) {
      status = code;
      return this;
    },
    json(payload: any) {
      body = payload;
      return this;
    },
  };
  await mw(req, res, () => {
    nextCalled = true;
  });
  return { req, status, body, next: nextCalled };
};

const sign = (claims: Record<string, any>, options: any = {}) =>
  jwt.sign(claims, SECRET, { algorithm: 'HS256', ...options });

describe.each(SERVICES)('$name / protect — admin account lifecycle', ({ protect, setLive }) => {
  beforeEach(() => jest.clearAllMocks());

  it('rejects a missing token', async () => {
    const out = await call(protect);
    expect(out.status).toBe(401);
    expect(out.next).toBe(false);
  });

  it('rejects an EXPIRED token', async () => {
    setLive(live());
    const out = await call(protect, sign({ id: 'adm_1', role: 'admin', token_version: 3 }, { expiresIn: '-1s' }));
    expect(out.status).toBe(401);
    expect(out.next).toBe(false);
  });

  it('rejects a token signed with the wrong secret', async () => {
    setLive(live());
    const forged = jwt.sign({ id: 'adm_1', role: 'admin', token_version: 3 }, 'wrong', { algorithm: 'HS256' });
    const out = await call(protect, forged);
    expect(out.status).toBe(401);
    expect(out.next).toBe(false);
  });

  it('rejects a REVOKED session (token_version bumped) with TOKEN_VERSION_INVALID', async () => {
    setLive(live({ token_version: 4 }));
    const out = await call(protect, sign({ id: 'adm_1', role: 'admin', token_version: 3 }));
    expect(out.status).toBe(401);
    expect(out.body?.code).toBe('TOKEN_VERSION_INVALID');
    expect(out.next).toBe(false);
  });

  it('rejects an INACTIVE (blocked) admin even with a valid token', async () => {
    setLive(live({ status: 'blocked' }));
    const out = await call(protect, sign({ id: 'adm_1', role: 'admin', token_version: 3 }));
    expect(out.status).toBe(403);
    expect(out.body?.code).toBe('ACCOUNT_BLOCKED');
    expect(out.next).toBe(false);
  });

  it('rejects a DELETED admin', async () => {
    setLive(live({ isDeleted: true, deleted_at: '2026-01-01T00:00:00.000Z' }));
    const out = await call(protect, sign({ id: 'adm_1', role: 'admin', token_version: 3 }));
    expect(out.status).toBe(403);
    expect(out.next).toBe(false);
  });

  it('rejects a vanished admin record', async () => {
    setLive(null);
    const out = await call(protect, sign({ id: 'adm_gone', role: 'admin', token_version: 3 }));
    expect(out.status).toBe(401);
    expect(out.next).toBe(false);
  });

  it('strips a DOWNGRADED sub-role — the token claim is not trusted', async () => {
    // The token claims super_admin; the live record has no admin_role.
    setLive(live({ admin_role: null }));
    const out = await call(protect, sign({ id: 'adm_1', role: 'admin', admin_role: 'super_admin', token_version: 3 }));
    expect(out.next).toBe(true);
    expect(out.req.user?.admin_role).toBeUndefined();
  });

  it('an UNASSIGNED admin passes protect but is refused by the admin gate', async () => {
    setLive(live({ admin_role: null }));
    const out = await call(protect, sign({ id: 'adm_1', role: 'admin', token_version: 3 }));
    expect(out.next).toBe(true);

    let gateStatus = 0;
    let gateNext = false;
    const gateRes: any = {
      status(code: number) {
        gateStatus = code;
        return this;
      },
      json() {
        return this;
      },
    };
    (SERVICES.find((s) => s.protect === protect) as Service).admin(out.req, gateRes, () => {
      gateNext = true;
    });
    expect(gateNext).toBe(false);
    expect(gateStatus).toBe(403);
  });

  it('admits a healthy, assigned admin and exposes the LIVE sub-role', async () => {
    setLive(live());
    const out = await call(protect, sign({ id: 'adm_1', role: 'admin', token_version: 3 }));
    expect(out.next).toBe(true);
    expect(out.req.user?.admin_role).toBe('finance_admin');
  });
});


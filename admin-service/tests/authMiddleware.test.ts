/**
 * Auth middleware negative tests (C1/C2/H1 regressions):
 * the admin control plane must fail CLOSED on every unverifiable state —
 * missing/invalid tokens, non-admin identities, disabled admins, revoked
 * sessions (token_version), and an unreachable auth-service.
 */
import jwt from 'jsonwebtoken';

jest.mock('../src/clients/auth.client', () => ({
  AuthClient: {
    getUserInternal: jest.fn(),
    getCustomerProfile: jest.fn(),
    getCustomerAddresses: jest.fn(),
    getAdminActivityLogs: jest.fn(),
    createAdminActivityLog: jest.fn(),
    searchUsers: jest.fn(),
    getAllUsers: jest.fn(),
  },
}));

jest.mock('../src/cache/cache.service', () => {
  const store = new Map<string, string>();
  return {
    CacheService: {
      get: jest.fn(async (key: string) => {
        const raw = store.get(key);
        return raw ? JSON.parse(raw) : null;
      }),
      set: jest.fn(async (key: string, value: any) => {
        store.set(key, JSON.stringify(value));
      }),
      delete: jest.fn(async (key: string) => { store.delete(key); }),
    },
    __cacheStore: store,
  };
});

import { authMiddleware } from '../src/middlewares/authMiddleware.js';
import { AuthClient } from '../src/clients/auth.client';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { __cacheStore } = require('../src/cache/cache.service');

const SECRET = 'test-jwt-secret';
process.env.JWT_SECRET = SECRET;

const mockReqRes = (headers: Record<string, any> = {}) => {
  const req: any = { headers, ip: '127.0.0.1', socket: { remoteAddress: '127.0.0.1' } };
  const res: any = {
    statusCode: 200,
    body: null as any,
    status(code: number) { this.statusCode = code; return this; },
    json(payload: any) { this.body = payload; return this; },
  };
  return { req, res };
};

const signToken = (claims: object) => jwt.sign(claims as any, SECRET, { algorithm: 'HS256' });

const activeAdminProfile = {
  id: 'adm_1',
  role: 'admin',
  admin_role: 'finance_admin',
  status: 'active',
  isDeleted: false,
  token_version: 3,
  permissions: ['FINANCE_VIEW'],
  name: 'Test Admin',
};

beforeEach(() => {
  __cacheStore.clear();
  (AuthClient.getUserInternal as jest.Mock).mockReset();
});

describe('authMiddleware — authentication', () => {
  it('rejects missing Authorization header with 401', async () => {
    const { req, res } = mockReqRes();
    const next = jest.fn();
    await authMiddleware(req, res, next);
    expect(res.statusCode).toBe(401);
    expect(next).not.toHaveBeenCalled();
  });

  it('rejects non-Bearer schemes with 401', async () => {
    const { req, res } = mockReqRes({ authorization: `Basic ${Buffer.from('a:b').toString('base64')}` });
    const next = jest.fn();
    await authMiddleware(req, res, next);
    expect(res.statusCode).toBe(401);
    expect(next).not.toHaveBeenCalled();
  });

  it('rejects a token signed with the wrong secret with 401', async () => {
    const forged = jwt.sign({ id: 'adm_1', role: 'admin', token_version: 3 }, 'wrong-secret', { algorithm: 'HS256' });
    const { req, res } = mockReqRes({ authorization: `Bearer ${forged}` });
    const next = jest.fn();
    await authMiddleware(req, res, next);
    expect(res.statusCode).toBe(401);
    expect(res.body.errorCode).toBe('INVALID_TOKEN');
    expect(next).not.toHaveBeenCalled();
  });

  it('rejects expired tokens with TOKEN_EXPIRED', async () => {
    const expired = jwt.sign({ id: 'adm_1', role: 'admin', token_version: 3 }, SECRET, { algorithm: 'HS256', expiresIn: '-1s' });
    const { req, res } = mockReqRes({ authorization: `Bearer ${expired}` });
    const next = jest.fn();
    await authMiddleware(req, res, next);
    expect(res.statusCode).toBe(401);
    expect(res.body.errorCode).toBe('TOKEN_EXPIRED');
  });

  it('rejects customer (non-admin) tokens with 403 before any profile lookup', async () => {
    const customerToken = signToken({ id: 'cust_1', role: 'user', token_version: 1 });
    const { req, res } = mockReqRes({ authorization: `Bearer ${customerToken}` });
    const next = jest.fn();
    await authMiddleware(req, res, next);
    expect(res.statusCode).toBe(403);
    expect(AuthClient.getUserInternal).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  it('ignores client-forged x-admin-role / role headers (identity comes from JWT + live profile only)', async () => {
    const { req, res } = mockReqRes({ 'x-admin-role': 'super_admin' });
    const next = jest.fn();
    await authMiddleware(req, res, next);
    expect(res.statusCode).toBe(401);
    expect(next).not.toHaveBeenCalled();
  });
});

describe('authMiddleware — live authorization & revocation', () => {
  it('fails CLOSED (503) when auth-service is unreachable', async () => {
    (AuthClient.getUserInternal as jest.Mock).mockRejectedValue(new Error('ECONNREFUSED'));
    const token = signToken({ id: 'adm_1', role: 'admin', token_version: 3 });
    const { req, res } = mockReqRes({ authorization: `Bearer ${token}` });
    const next = jest.fn();
    await authMiddleware(req, res, next);
    expect(res.statusCode).toBe(503);
    expect(next).not.toHaveBeenCalled();
  });

  it('denies (403) when the admin id no longer exists', async () => {
    (AuthClient.getUserInternal as jest.Mock).mockResolvedValue(null);
    const token = signToken({ id: 'adm_gone', role: 'admin', token_version: 1 });
    const { req, res } = mockReqRes({ authorization: `Bearer ${token}` });
    const next = jest.fn();
    await authMiddleware(req, res, next);
    expect(res.statusCode).toBe(403);
    expect(next).not.toHaveBeenCalled();
  });

  it('denies a DISABLED admin even with a valid, unexpired token', async () => {
    (AuthClient.getUserInternal as jest.Mock).mockResolvedValue({ ...activeAdminProfile, status: 'disabled' });
    const token = signToken({ id: 'adm_1', role: 'admin', token_version: 3 });
    const { req, res } = mockReqRes({ authorization: `Bearer ${token}` });
    const next = jest.fn();
    await authMiddleware(req, res, next);
    expect(res.statusCode).toBe(401);
    expect(res.body.errorCode).toBe('ADMIN_DISABLED');
  });

  it('denies a soft-deleted admin', async () => {
    (AuthClient.getUserInternal as jest.Mock).mockResolvedValue({ ...activeAdminProfile, isDeleted: true });
    const token = signToken({ id: 'adm_1', role: 'admin', token_version: 3 });
    const { req, res } = mockReqRes({ authorization: `Bearer ${token}` });
    const next = jest.fn();
    await authMiddleware(req, res, next);
    expect(res.statusCode).toBe(401);
    expect(res.body.errorCode).toBe('ADMIN_DISABLED');
  });

  it('denies a REVOKED session (token_version bump) with 401', async () => {
    (AuthClient.getUserInternal as jest.Mock).mockResolvedValue({ ...activeAdminProfile, token_version: 4 });
    const token = signToken({ id: 'adm_1', role: 'admin', token_version: 3 });
    const { req, res } = mockReqRes({ authorization: `Bearer ${token}` });
    const next = jest.fn();
    await authMiddleware(req, res, next);
    expect(res.statusCode).toBe(401);
    expect(res.body.errorCode).toBe('TOKEN_VERSION_INVALID');
  });

  it('demotes the sub-role from the LIVE profile, not the token claim (F9)', async () => {
    (AuthClient.getUserInternal as jest.Mock).mockResolvedValue(activeAdminProfile);
    // The token claims a super_admin sub-role; the live record says finance_admin.
    const token = signToken({ id: 'adm_1', role: 'admin', admin_role: 'super_admin', token_version: 3 });
    const { req, res } = mockReqRes({ authorization: `Bearer ${token}` });
    const next = jest.fn();
    await authMiddleware(req, res, next);
    expect(next).toHaveBeenCalled();
    // `role` is the principal type; the matrix key is the live admin_role.
    expect(req.user.role).toBe('admin');
    expect(req.user.admin_role).toBe('finance_admin');
    expect(req.user.permissions).toEqual(['FINANCE_VIEW']);
    expect(req.accessToken).toBe(token);
  });

  it('grants super_admin only when the live profile says so', async () => {
    (AuthClient.getUserInternal as jest.Mock).mockResolvedValue({ ...activeAdminProfile, role: 'super_admin', admin_role: 'super_admin' });
    const token = signToken({ id: 'adm_2', role: 'admin', token_version: 3 });
    const { req, res } = mockReqRes({ authorization: `Bearer ${token}` });
    const next = jest.fn();
    await authMiddleware(req, res, next);
    expect(next).toHaveBeenCalled();
    expect(req.user.role).toBe('admin');
    expect(req.user.admin_role).toBe('super_admin');
  });

  it('denies an admin whose LIVE record has no assigned sub-role (F9)', async () => {
    (AuthClient.getUserInternal as jest.Mock).mockResolvedValue({ ...activeAdminProfile, admin_role: null });
    // A token claim cannot supply the missing role.
    const token = signToken({ id: 'adm_1', role: 'admin', admin_role: 'super_admin', token_version: 3 });
    const { req, res } = mockReqRes({ authorization: `Bearer ${token}` });
    const next = jest.fn();
    await authMiddleware(req, res, next);
    expect(res.statusCode).toBe(403);
    expect(res.body.errorCode).toBe('FORBIDDEN_NO_ADMIN_ROLE');
    expect(next).not.toHaveBeenCalled();
  });

  it('denies an admin whose live sub-role is unrecognised (no super_admin default)', async () => {
    (AuthClient.getUserInternal as jest.Mock).mockResolvedValue({ ...activeAdminProfile, admin_role: 'root' });
    const token = signToken({ id: 'adm_1', role: 'admin', token_version: 3 });
    const { req, res } = mockReqRes({ authorization: `Bearer ${token}` });
    const next = jest.fn();
    await authMiddleware(req, res, next);
    expect(res.statusCode).toBe(403);
    expect(res.body.errorCode).toBe('FORBIDDEN_NO_ADMIN_ROLE');
    expect(next).not.toHaveBeenCalled();
  });

  it('denies when live profile role is no longer admin (role downgrade revocation)', async () => {
    (AuthClient.getUserInternal as jest.Mock).mockResolvedValue({ ...activeAdminProfile, role: 'user', admin_role: null });
    const token = signToken({ id: 'adm_1', role: 'admin', token_version: 3 });
    const { req, res } = mockReqRes({ authorization: `Bearer ${token}` });
    const next = jest.fn();
    await authMiddleware(req, res, next);
    expect(res.statusCode).toBe(403);
    expect(next).not.toHaveBeenCalled();
  });
});


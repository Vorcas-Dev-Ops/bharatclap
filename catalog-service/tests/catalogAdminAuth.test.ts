import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import jwt from 'jsonwebtoken';

/**
 * Regression suite for the admin 401 on catalog-service.
 *
 * `protect` used to resolve the live principal through the PUBLIC
 * `GET /api/users/:id` endpoint, whose "safe profile" deliberately omits
 * token_version / admin_role / permissions. The comparison therefore always
 * ran against token_version 0, so any session whose token carried a non-zero
 * version was rejected with TOKEN_VERSION_INVALID — and a refreshed token
 * carried the same non-zero version, so the client could never recover.
 *
 * These tests pin the contract that fixes it: live auth state is read from
 * the INTERNAL endpoint, the claim is compared against the real live value,
 * and the assigned sub-role reaches the request.
 */

const JWT_SECRET = 'catalog-auth-test-jwt-secret';
const INTERNAL_SERVICE_KEY = 'catalog-auth-test-internal-key';
const ADMIN_ID = '11111111-2222-3333-4444-555555555555';

process.env.JWT_SECRET = JWT_SECRET;
process.env.INTERNAL_SERVICE_KEY = INTERNAL_SERVICE_KEY;

interface LiveState {
  id: string;
  role: string;
  admin_role?: string;
  status: string;
  token_version: number;
  isDeleted: boolean;
  permissions: string[];
}

let liveState: LiveState | null = null;
let lastRequestUrl = '';
let lastServiceKey = '';

/** Stand-in for auth-service's internal endpoint. */
const server = http.createServer((req, res) => {
  lastRequestUrl = req.url || '';
  lastServiceKey = String(req.headers['x-internal-service-key'] || '');
  if (!liveState) {
    res.writeHead(404, { 'Content-Type': 'application/json' }).end('{}');
    return;
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ...liveState, _id: liveState.id, tokenVersion: liveState.token_version }));
});

let setupPromise: Promise<any> | undefined;
const setup = () =>
  (setupPromise ??= (async () => {
    const port = await new Promise<number>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port))
    );
    // Must be set before the middleware module is loaded: the internal client
    // resolves the auth-service origin once, at import time.
    process.env.AUTH_SERVICE_URL = `http://127.0.0.1:${port}`;
    return import('../src/middleware/authMiddleware');
  })());

after(() => server.close());

const makeRes = () => {
  const res: any = { statusCode: 200, body: undefined as any };
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (payload: any) => {
    res.body = payload;
    return res;
  };
  return res;
};

const sign = (tokenVersion: number, extra: Record<string, any> = {}) =>
  jwt.sign(
    { id: ADMIN_ID, role: 'admin', subject_type: 'admin', token_version: tokenVersion, ...extra },
    JWT_SECRET,
    { expiresIn: '1h' }
  );

const runProtect = async (token: string) => {
  const mod = await setup();
  const req: any = { headers: { authorization: `Bearer ${token}` } };
  const res = makeRes();
  let nextCalled = false;
  await (mod.protect as any)(req, res, () => {
    nextCalled = true;
  });
  return { req, res, nextCalled };
};

const liveAdmin = (overrides: Partial<LiveState> = {}): LiveState => ({
  id: ADMIN_ID,
  role: 'admin',
  admin_role: 'super_admin',
  status: 'active',
  token_version: 1,
  isDeleted: false,
  permissions: [],
  ...overrides,
});

test('a session whose claim matches the live token_version is accepted', async () => {
  liveState = liveAdmin({ token_version: 1 });

  const { res, nextCalled, req } = await runProtect(sign(1));

  assert.equal(nextCalled, true, 'protect must call next() for a live session');
  assert.equal(res.statusCode, 200);
  assert.equal(res.body, undefined, 'no error body on success');
  assert.equal(req.user._id, ADMIN_ID);
});

test('live auth state is read from the internal endpoint with the service key', async () => {
  liveState = liveAdmin({ token_version: 1 });

  await runProtect(sign(1));

  assert.equal(lastRequestUrl, `/api/users/internal/${ADMIN_ID}`);
  assert.equal(lastServiceKey, INTERNAL_SERVICE_KEY);
});

test('the assigned sub-role and permissions come from the live record', async () => {
  liveState = liveAdmin({ admin_role: 'finance_admin', permissions: ['finance:revenue_view'] });

  const { req, nextCalled } = await runProtect(sign(1));

  assert.equal(nextCalled, true);
  assert.equal(req.user.admin_role, 'finance_admin');
  assert.deepEqual(req.user.permissions, ['finance:revenue_view']);
});

test('a session whose claim is behind the live token_version is rejected', async () => {
  liveState = liveAdmin({ token_version: 2 });

  const { res, nextCalled } = await runProtect(sign(1));

  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, 'TOKEN_VERSION_INVALID');
});

test('a claim ahead of the live token_version is rejected too', async () => {
  liveState = liveAdmin({ token_version: 0 });

  const { res, nextCalled } = await runProtect(sign(1));

  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, 'TOKEN_VERSION_INVALID');
});

test('a token issued before a token_version bump is rejected', async () => {
  // The old implementation read the live version from the public profile,
  // where it is always absent, so this case compared 0 against 0 and let the
  // revoked token through.
  liveState = liveAdmin({ token_version: 1 });

  const { res, nextCalled } = await runProtect(sign(0));

  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, 'TOKEN_VERSION_INVALID');
});

test('a suspended account is refused', async () => {
  liveState = liveAdmin({ status: 'blocked' });

  const { res, nextCalled } = await runProtect(sign(1));

  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, 'ACCOUNT_BLOCKED');
});

test('a deleted account is refused', async () => {
  liveState = liveAdmin({ isDeleted: true });

  const { res, nextCalled } = await runProtect(sign(1));

  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, 'ACCOUNT_DELETED');
});

test('an unknown principal is refused', async () => {
  liveState = null;

  const { res, nextCalled } = await runProtect(sign(1));

  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.message, 'Not authorized, user not found');
});

test('the admin guard admits an assigned sub-role and refuses an unassigned one', async () => {
  const mod = await setup();
  const run = (user: any) => {
    const res = makeRes();
    let nextCalled = false;
    (mod.admin as any)({ user }, res, () => {
      nextCalled = true;
    });
    return { res, nextCalled };
  };

  const allowed = run({ _id: ADMIN_ID, role: 'admin', admin_role: 'super_admin' });
  assert.equal(allowed.nextCalled, true);

  const unassigned = run({ _id: ADMIN_ID, role: 'admin' });
  assert.equal(unassigned.nextCalled, false);
  assert.equal(unassigned.res.statusCode, 403);

  const notAdmin = run({ _id: ADMIN_ID, role: 'customer' });
  assert.equal(notAdmin.nextCalled, false);
  assert.equal(notAdmin.res.statusCode, 403);
});

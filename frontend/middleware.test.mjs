import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { NextRequest } from 'next/server.js';
import { middleware } from './middleware.ts';

const SECRET = 'middleware-test-secret';

const token = ({
  role = 'admin',
  id = 'admin-1',
  expiresIn = 3600,
  secret = SECRET,
  purpose,
} = {}) => {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    id,
    role,
    token_version: 1,
    exp: Math.floor(Date.now() / 1000) + expiresIn,
    ...(purpose ? { purpose } : {}),
  })).toString('base64url');
  const signature = createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${signature}`;
};

const request = (path, cookies = {}) => {
  const cookieHeader = Object.entries(cookies)
    .map(([name, value]) => `${name}=${encodeURIComponent(value)}`)
    .join('; ');
  return new NextRequest(`https://bharatclap.test${path}`, {
    headers: cookieHeader ? { cookie: cookieHeader } : undefined,
  });
};

const originalSecret = process.env.JWT_SECRET;

test.beforeEach(() => {
  process.env.JWT_SECRET = SECRET;
});

test.after(() => {
  if (originalSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = originalSecret;
});

test('client session hints never authorize a protected page', async () => {
  const res = await middleware(request('/admin/dashboard', {
    session_hint: '1',
    userRole: 'admin',
  }));

  assert.equal(res.status, 307);
  assert.equal(new URL(res.headers.get('location')).pathname, '/admin/login');
});

test('a valid signed admin session reaches the protected page', async () => {
  const res = await middleware(request('/admin/dashboard', {
    access_token: token(),
  }));

  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-middleware-next'), '1');
});

test('a customer token cannot access admin routes even with an admin role cookie', async () => {
  const res = await middleware(request('/admin/dashboard', {
    access_token: token({ role: 'customer' }),
    userRole: 'admin',
  }));

  assert.equal(res.status, 307);
  assert.equal(new URL(res.headers.get('location')).pathname, '/');
});

test('expired, invalid, and purpose-bound tokens fail closed', async () => {
  for (const accessToken of [
    token({ expiresIn: -60 }),
    token({ secret: 'wrong-secret' }),
    token({ purpose: 'deletion' }),
  ]) {
    const res = await middleware(request('/provider/dashboard', { access_token: accessToken }));
    assert.equal(res.status, 307);
    assert.equal(new URL(res.headers.get('location')).pathname, '/provider/login');
    assert.ok(res.headers.get('set-cookie')?.includes('access_token='));
  }
});

test('missing JWT configuration fails closed', async () => {
  delete process.env.JWT_SECRET;
  const res = await middleware(request('/user/bookings', {
    access_token: token({ role: 'customer' }),
  }));

  assert.equal(res.status, 307);
  assert.equal(new URL(res.headers.get('location')).pathname, '/login');
});

test('provider and customer tokens reach only their own protected areas', async () => {
  const provider = await middleware(request('/provider/dashboard', {
    access_token: token({ role: 'provider', id: 'provider-1' }),
  }));
  const customer = await middleware(request('/user/bookings', {
    access_token: token({ role: 'customer', id: 'customer-1' }),
  }));
  const wrongArea = await middleware(request('/user/bookings', {
    access_token: token({ role: 'provider', id: 'provider-1' }),
  }));

  assert.equal(provider.status, 200);
  assert.equal(customer.status, 200);
  assert.equal(wrongArea.status, 307);
});

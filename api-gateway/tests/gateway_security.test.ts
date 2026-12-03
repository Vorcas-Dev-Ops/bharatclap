/**
 * The gateway's security perimeter.
 *
 * Three things are asserted here, and all three are load-bearing:
 *
 *   1. The origin allowlist. A wildcard origin with `credentials: true` is an
 *      open CORS policy, so the gateway names its origins and a request from
 *      anywhere else has to be refused.
 *   2. The cookie-to-bearer bridge and its CSRF rule. The browser session
 *      lives in an httpOnly cookie, so a cookie-authenticated mutation that
 *      arrives without the `X-Requested-With` header (or from a foreign
 *      origin) has to be refused -- that is the cross-site request forgery
 *      barrier.
 *   3. The client-error payload validation. The endpoint accepts whatever the
 *      browser sends, so the normaliser has to drop unknown fields, cap every
 *      value and redact anything credential-shaped before it is stored.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { getAllowedOrigins, isAllowedOrigin } from '../src/utils/corsConfig';
import { gatewayCookieAuth } from '../src/middleware/cookieAuth';
import { normalizeClientError, normalizeClientErrorBatch } from '@bharatclap/shared';

interface MockRequestOptions {
  method?: string;
  url?: string;
  headers?: Record<string, string>;
  cookies?: Record<string, string>;
}

const makeRequest = (options: MockRequestOptions = {}) => {
  const headers: Record<string, string> = { ...(options.headers || {}) };
  const req: any = {
    method: options.method || 'GET',
    url: options.url || '/api/users',
    originalUrl: options.url || '/api/users',
    headers,
    cookies: options.cookies || {},
    query: {},
    get(name: string) {
      return headers[name.toLowerCase()];
    },
  };
  return req;
};

const makeResponse = () => {
  const res: any = {
    statusCode: 200,
    body: undefined as any,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(payload: any) {
      res.body = payload;
      return res;
    },
  };
  return res;
};

const run = (req: any, res: any) => {
  let nextCalled = false;
  gatewayCookieAuth(req, res, () => {
    nextCalled = true;
  });
  return nextCalled;
};

// ---------------------------------------------------------------------------
// Origin allowlist
// ---------------------------------------------------------------------------

test('the production origins are allowed', () => {
  assert.equal(isAllowedOrigin('https://bharatclap.in'), true);
  assert.equal(isAllowedOrigin('https://admin.bharatclap.in'), true);
  assert.equal(isAllowedOrigin('https://partner.bharatclap.in'), true);
});

test('a foreign origin is refused', () => {
  assert.equal(isAllowedOrigin('https://evil.example.com'), false);
  assert.equal(isAllowedOrigin('https://bharatclap.in.evil.example'), false);
});

test('a missing origin is refused', () => {
  assert.equal(isAllowedOrigin(undefined), false);
  assert.equal(isAllowedOrigin(null), false);
  assert.equal(isAllowedOrigin(''), false);
});

test('the origin list contains the production defaults', () => {
  const origins = getAllowedOrigins();
  assert.ok(origins.includes('https://bharatclap.in'));
  assert.ok(origins.includes('https://admin.bharatclap.in'));
});

test('an origin configured through the environment is allowed', () => {
  const previous = process.env.CORS_ORIGINS;
  process.env.CORS_ORIGINS = 'https://deploy-preview.bharatclap.in';
  try {
    assert.equal(isAllowedOrigin('https://deploy-preview.bharatclap.in'), true);
    assert.ok(getAllowedOrigins().includes('https://deploy-preview.bharatclap.in'));
  } finally {
    if (previous === undefined) delete process.env.CORS_ORIGINS;
    else process.env.CORS_ORIGINS = previous;
  }
});

// ---------------------------------------------------------------------------
// Cookie authentication and CSRF
// ---------------------------------------------------------------------------

test('a request outside /api is left completely alone', () => {
  const req = makeRequest({ url: '/health', headers: { cookie: 'access_token=abc' } });
  const res = makeResponse();
  assert.equal(run(req, res), true);
  assert.equal(req.headers.authorization, undefined);
});

test('a request that already carries a bearer token is left alone', () => {
  const req = makeRequest({
    method: 'POST',
    headers: { authorization: 'Bearer already-here' },
  });
  const res = makeResponse();
  assert.equal(run(req, res), true);
  assert.equal(req.headers.authorization, 'Bearer already-here');
});

test('the cookie becomes a bearer token for the downstream service', () => {
  const req = makeRequest({
    method: 'GET',
    headers: { cookie: 'access_token=session-token-123' },
  });
  const res = makeResponse();
  assert.equal(run(req, res), true);
  assert.equal(req.headers.authorization, 'Bearer session-token-123');
});

test('a cross-site cookie-authenticated mutation without the CSRF header is refused', () => {
  const req = makeRequest({
    method: 'POST',
    headers: {
      cookie: 'access_token=session-token-123',
      origin: 'https://evil.example.com',
    },
  });
  const res = makeResponse();
  assert.equal(run(req, res), false);
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.errorCode, 'FORBIDDEN_CSRF');
});

test('a script-initiated cookie-authenticated mutation is allowed', () => {
  const req = makeRequest({
    method: 'POST',
    headers: {
      cookie: 'access_token=session-token-123',
      origin: 'https://evil.example.com',
      'x-requested-with': 'XMLHttpRequest',
    },
  });
  const res = makeResponse();
  assert.equal(run(req, res), true);
  assert.equal(req.headers.authorization, 'Bearer session-token-123');
});

test('a first-party cookie-authenticated mutation is allowed even without the header', () => {
  const req = makeRequest({
    method: 'POST',
    headers: {
      cookie: 'access_token=session-token-123',
      origin: 'https://bharatclap.in',
    },
  });
  const res = makeResponse();
  assert.equal(run(req, res), true);
  assert.equal(req.headers.authorization, 'Bearer session-token-123');
});

test('an unauthenticated mutation is not a CSRF candidate', () => {
  const req = makeRequest({
    method: 'POST',
    headers: { origin: 'https://evil.example.com' },
  });
  const res = makeResponse();
  assert.equal(run(req, res), true);
  assert.equal(res.statusCode, 200);
});

test('a read with a cookie never needs the CSRF header', () => {
  const req = makeRequest({
    method: 'GET',
    headers: {
      cookie: 'access_token=session-token-123',
      origin: 'https://evil.example.com',
    },
  });
  const res = makeResponse();
  assert.equal(run(req, res), true);
  assert.equal(res.statusCode, 200);
});

// ---------------------------------------------------------------------------
// Client-error payload validation
// ---------------------------------------------------------------------------

test('a client error without a message is rejected', () => {
  const parsed = normalizeClientError({ message: '   ' });
  assert.equal(parsed.ok, false);
  assert.equal(normalizeClientError(null).ok, false);
  assert.equal(normalizeClientError('boom').ok, false);
  assert.equal(normalizeClientError([]).ok, false);
});

test('a client error keeps its message and defaults to the user category', () => {
  const parsed = normalizeClientError({ message: 'Cannot read property of undefined' });
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.value.message, 'Cannot read property of undefined');
  assert.equal(parsed.value.category, 'user');
  assert.equal(parsed.value.stack, null);
});

test('the provider category survives, an unknown one does not', () => {
  const provider = normalizeClientError({ message: 'boom', category: 'provider' });
  assert.equal(provider.ok && provider.value.category, 'provider');

  const unknown = normalizeClientError({ message: 'boom', category: 'administrator' });
  assert.equal(unknown.ok && unknown.value.category, 'user');
});

test('an oversized message is capped', () => {
  const parsed = normalizeClientError({ message: 'x'.repeat(5000) });
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.value.message.length, 500);
});

test('unknown fields and unknown context keys are dropped', () => {
  const parsed = normalizeClientError({
    message: 'boom',
    secretKey: 'do-not-store-me',
    context: { route: '/checkout', password: 'hunter2', city: 'Bengaluru' },
  });
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal((parsed.value as any).secretKey, undefined);
  assert.deepEqual(parsed.value.context, { route: '/checkout', city: 'Bengaluru' });
});

test('a credential in the message is redacted', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NSJ9.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk';
  const parsed = normalizeClientError({ message: `request failed with ${jwt}` });
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.value.message.includes(jwt), false);
  assert.equal(parsed.value.message.includes('[REDACTED_TOKEN]'), true);
});

test('a bearer token in the message is redacted', () => {
  const parsed = normalizeClientError({ message: 'Authorization: Bearer abcdef1234567890' });
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.value.message.includes('abcdef1234567890'), false);
});

test('a batch accepts several errors', () => {
  const parsed = normalizeClientErrorBatch({
    errors: [{ message: 'first' }, { message: 'second' }],
  });
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.value.length, 2);
  assert.equal(parsed.value[0].message, 'first');
});

test('a batch drops the entries that are not valid errors', () => {
  const parsed = normalizeClientErrorBatch({
    errors: [{ message: 'first' }, 'garbage', { message: '' }],
  });
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.value.length, 1);
});

test('an empty batch is rejected', () => {
  assert.equal(normalizeClientErrorBatch({ errors: [] }).ok, false);
  assert.equal(normalizeClientErrorBatch({ errors: [{ message: '' }] }).ok, false);
});

test('a single error is accepted without the batch wrapper', () => {
  const parsed = normalizeClientErrorBatch({ message: 'single' });
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.value.length, 1);
  assert.equal(parsed.value[0].message, 'single');
});
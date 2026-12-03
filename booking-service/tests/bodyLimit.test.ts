/**
 * BODY-SIZE LIMIT — regression suite.
 *
 * The gateway proxies the raw request body without parsing it, so this
 * service is the only place a body size can be bounded. The service used to
 * accept 50 MB on EVERY route — including public ones such as
 * `POST /api/pricing/quote`, which is a cheap memory-exhaustion vector.
 *
 * The fix scopes the large allowance to the two job-execution endpoints that
 * actually carry base64 photos, and caps everything else at 2 MB. An
 * oversized body must be answered with 413 (a client error) and must NOT be
 * routed through the shared error handler, which writes a row to
 * `logs.system_logs` for every unhandled error — that turns one oversized
 * POST into a database write per request.
 */

// ── Mocks (before imports) ──────────────────────────────────────────────────
jest.mock('../src/config/db', () => ({
  __esModule: true,
  default: { query: jest.fn(async () => ({ rows: [], rowCount: 0 })) },
  getDb: jest.fn(() => ({ query: jest.fn(async () => ({ rows: [], rowCount: 0 })) })),
}));

jest.mock('../src/config/redis', () => ({
  __esModule: true,
  default: { status: 'ready' },
  getCache: jest.fn(async () => null),
  setCache: jest.fn(async () => undefined),
  deleteCache: jest.fn(async () => undefined),
}));

import http from 'http';
import app from '../src/app';

/** Boots the app on an ephemeral port and POSTs `body` to `path`. */
const post = (server: http.Server, path: string, body: string): Promise<number> =>
  new Promise((resolve, reject) => {
    const { port } = server.address() as any;
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode || 0));
      }
    );
    req.on('error', reject);
    req.end(body);
  });

describe('body-size limits', () => {
  let server: http.Server;
  const bigBody = JSON.stringify({ x: 'a'.repeat(3 * 1024 * 1024) }); // ~3 MB

  beforeAll((done) => {
    server = app.listen(0, () => done());
  });

  afterAll((done) => {
    server.close(() => done());
  });

  it('rejects an oversized body on a PUBLIC route with 413', async () => {
    const status = await post(server, '/api/pricing/quote', bigBody);
    expect(status).toBe(413);
  });

  it('still accepts an oversized body on the photo-bearing route', async () => {
    // The photo endpoint must keep its 50 MB allowance — otherwise every job
    // photo upload breaks. It never reaches the controller without a token,
    // so the answer here is the auth failure, NOT a 413.
    const status = await post(server, '/api/bookings/b-1/start-service', bigBody);
    expect(status).not.toBe(413);
  });

  it('does not answer an oversized body with 500', async () => {
    const status = await post(server, '/api/pricing/quote', bigBody);
    expect(status).not.toBe(500);
  });
});
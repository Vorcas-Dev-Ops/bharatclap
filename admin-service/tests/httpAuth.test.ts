/**
 * HTTP-level wiring tests: protected admin surfaces must reject anonymous
 * and forged requests before any upstream aggregation runs, while the
 * public/observability endpoints stay reachable without a session.
 */
process.env.JWT_SECRET = 'test-jwt-secret';
process.env.NODE_ENV = 'test';

import request from 'supertest';
import app from '../src/app.js';

describe('admin control plane — unauthenticated surface', () => {
  const PROTECTED_PATHS = [
    '/api/v1/admin/dashboard',
    '/api/v1/admin/charts/revenue-chart',
    '/api/v1/admin/search?q=ac',
    '/api/v1/admin/finance',
    '/api/v1/admin/noc',
    '/api/v1/admin/audit',
    '/api/v1/admin/customers/cust_1/360',
    '/api/v1/admin/providers/prov_1/360',
    '/api/v1/admin/settings',
    '/api/v1/admin/system',
    '/api/v1/admin/logs/system',
  ];

  it.each(PROTECTED_PATHS)('401 without a token: %s', async (path) => {
    const res = await request(app).get(path);
    expect(res.status).toBe(401);
    expect(res.body.errorCode).toBe('UNAUTHENTICATED');
  });

  it('401 on mutations without a token', async () => {
    const put = await request(app).put('/api/v1/admin/settings').send({ platformName: 'Evil' });
    expect(put.status).toBe(401);

    const intervene = await request(app).post('/api/v1/admin/chat/conv_1/intervene').send({ message: 'hi' });
    expect(intervene.status).toBe(401);
  });

  it('401 for a customer (non-admin) bearer token', async () => {
    // Signed with the configured test secret but role=user
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const jwt = require('jsonwebtoken');
    const token = jwt.sign({ id: 'cust_1', role: 'user', token_version: 1 }, 'test-jwt-secret', { algorithm: 'HS256' });
    const res = await request(app).get('/api/v1/admin/dashboard').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(403);
  });

  it('health/ready remain unauthenticated', async () => {
    const health = await request(app).get('/health');
    expect(health.status).toBe(200);
    const ready = await request(app).get('/api/v1/admin/ready');
    expect([200, 503]).toContain(ready.status);
  });

  it('public settings endpoint does not require a session', async () => {
    const res = await request(app).get('/api/v1/public/settings');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });
});

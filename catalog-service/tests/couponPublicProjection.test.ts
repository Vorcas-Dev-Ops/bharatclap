import test, { before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import express from 'express';
import jwt from 'jsonwebtoken';

/**
 * Regression suite for the coupon list projection.
 *
 * `GET /api/coupons` is reachable on the open edge (the Flutter coupon sheet
 * reads it to show the available offers), and it used to answer with the
 * whole `catalog.coupons` row — including `total_budget`,
 * `current_budget_spent`, `usage_limit`, `current_global_usage` and
 * `per_user_limit`. Those columns disclose the platform's marketing budget
 * and how much of it is left to harvest.
 *
 * The coupon CODE is meant to be public: it is what a customer types, and
 * `POST /api/coupons/validate` is what actually decides the discount. The
 * projection therefore keeps the offer and drops the budget.
 *
 * The admin screen still needs the budget, so it reads
 * `GET /api/coupons/admin`, which is gated on `catalog:view`.
 */

// Exercise the real controller, router and guards without Redis, a database
// or auth-service.
const cache = new Map<string, string>();
const cacheKeysWritten: string[] = [];
class FakeRedis {
  on() { return this; }
  subscribe() {}
  async publish() { return 0; }
  async get(key: string) { return cache.get(key) ?? null; }
  async set(key: string, value: unknown) {
    cacheKeysWritten.push(key);
    cache.set(key, String(value));
    return 'OK';
  }
  async incr(key: string) { const n = Number(cache.get(key) ?? 0) + 1; cache.set(key, String(n)); return n; }
  async del(...keys: string[]) { for (const key of keys) cache.delete(key); return keys.length; }
  async scan(_cursor: string, _match: string, pattern: string) {
    const expression = new RegExp('^' + pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
    return ['0', [...cache.keys()].filter(key => expression.test(key))];
  }
}
function stubModule(path: string, exports: unknown) {
  const id = require.resolve(path);
  require.cache[id] = { id, filename: id, loaded: true, exports } as NodeModule;
}
stubModule('ioredis', FakeRedis);
stubModule('../src/config/db', {
  getDb: () => {
    throw new Error('Coupon projection tests must not connect to a database');
  },
});
stubModule('../src/utils/internalApi', {
  // `protect` reads the LIVE principal (role, admin_role, status,
  // token_version) through the internal auth-state endpoint.
  getUserAuthState: async (id: string) => ({
    _id: id,
    id,
    role: id === 'customer' ? 'customer' : 'admin',
    admin_role: id === 'customer' ? undefined : id,
    status: 'active',
    token_version: 0,
    isDeleted: false,
    permissions: [],
  }),
  getUsersBatch: async () => [],
  getBookingsBatch: async () => [],
});

const { CouponRepository } = require('../src/repositories/couponRepository');

let listCalls = 0;
const COUPON = {
  id: 'coupon-1',
  _id: 'coupon-1',
  name: 'Monsoon Saver',
  code: 'MONSOON50',
  description: 'Flat 50 off',
  discount_type: 'flat',
  discountType: 'flat',
  discount_value: 50,
  discountValue: 50,
  currency: 'INR',
  min_order_amount: 299,
  minOrderAmount: 299,
  max_discount_limit: 50,
  maxDiscountLimit: 50,
  usage_limit: 5000,
  usageLimit: 5000,
  per_user_limit: 2,
  perUserLimit: 2,
  current_global_usage: 4123,
  currentGlobalUsage: 4123,
  total_budget: 250000,
  totalBudget: 250000,
  current_budget_spent: 206150,
  currentBudgetSpent: 206150,
  auto_apply: false,
  autoApply: false,
  is_featured: true,
  isFeatured: true,
  badge_label: 'Popular',
  badgeLabel: 'Popular',
  highlight_gradient: 'from-violet-500 to-purple-600',
  highlightGradient: 'from-violet-500 to-purple-600',
  start_date: new Date('2026-01-01T00:00:00Z'),
  startDate: new Date('2026-01-01T00:00:00Z'),
  expiry_date: new Date('2027-01-01T00:00:00Z'),
  expiryDate: new Date('2027-01-01T00:00:00Z'),
  status: 'active',
  is_first_order_only: false,
  isFirstOrderOnly: false,
  target_audience: ['all'],
  targetAudience: ['all'],
  allowed_services: [],
  allowedServices: [],
  allowed_categories: [],
  allowedCategories: [],
  allowed_memberships: [],
  allowedMemberships: [],
  isDeleted: false,
  legacy_mongo_id: null,
  created_at: new Date('2026-01-01T00:00:00Z'),
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updated_at: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
};

/** Columns that must never reach an unauthenticated caller. */
const MARKETING_INTERNALS = [
  'total_budget', 'totalBudget',
  'current_budget_spent', 'currentBudgetSpent',
  'usage_limit', 'usageLimit',
  'current_global_usage', 'currentGlobalUsage',
  'per_user_limit', 'perUserLimit',
];

let server: Server;
let base: string;
const secret = 'coupon-projection-tests-only-not-a-real-secret';
const token = (id: string) => jwt.sign({ id }, secret);

before(async () => {
  process.env.JWT_SECRET = secret;
  process.env.INTERNAL_SERVICE_KEY = 'coupon-projection-tests-only-internal-key';
  const app = express();
  app.use(express.json());
  app.use('/api/coupons', require('../src/routes/couponRoutes').default);
  server = await new Promise<Server>(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  base = `http://127.0.0.1:${address.port}/api/coupons`;
});

after(async () => {
  if (server) await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
});

beforeEach(() => {
  cache.clear();
  cacheKeysWritten.length = 0;
  listCalls = 0;
  CouponRepository.findWithPaging = async () => {
    listCalls += 1;
    return [{ ...COUPON }];
  };
});

test('the public list still answers without a token, so the coupon sheet keeps working', async () => {
  const res = await fetch(base);

  assert.equal(res.status, 200);
  const body = await res.json() as any[];
  assert.equal(body.length, 1);
  assert.equal(body[0].code, 'MONSOON50', 'the code is what a customer types');
  assert.equal(body[0].discountValue, 50);
  assert.equal(body[0].minOrderAmount, 299);
  assert.equal(body[0].autoApply, false);
  assert.equal(body[0].status, 'active');
  assert.ok(body[0].expiryDate, 'the sheet filters on the expiry date');
});

test('the public list drops every marketing-budget and redemption column', async () => {
  const res = await fetch(base);
  const body = await res.json() as any[];

  for (const field of MARKETING_INTERNALS) {
    assert.equal(
      field in body[0],
      false,
      `${field} must not be on the public coupon list`,
    );
  }
  assert.equal('legacy_mongo_id' in body[0], false, 'the legacy id is an internal join key');
});

test('the public list is still the coupon sheet, not an empty shell', async () => {
  const res = await fetch(base);
  const body = await res.json() as any[];

  for (const field of ['name', 'code', 'description', 'discountType', 'discountValue', 'currency']) {
    assert.equal(field in body[0], true, `${field} is shown in the coupon sheet`);
  }
});

test('the admin list refuses an unauthenticated caller', async () => {
  const res = await fetch(`${base}/admin`);

  assert.equal(res.status, 401);
  assert.equal(listCalls, 0, 'the guard must run before the repository');
});

test('the admin list refuses an admin whose role has no catalog cell', async () => {
  const res = await fetch(`${base}/admin`, {
    headers: { authorization: `Bearer ${token('finance_admin')}` },
  });

  assert.equal(res.status, 403);
  assert.equal(listCalls, 0, 'the permission check must run before the repository');
});

test('the admin list refuses a customer', async () => {
  const res = await fetch(`${base}/admin`, {
    headers: { authorization: `Bearer ${token('customer')}` },
  });

  assert.equal(res.status, 403);
  assert.equal(listCalls, 0);
});

test('an admin holding catalog:view still sees the budget', async () => {
  const res = await fetch(`${base}/admin`, {
    headers: { authorization: `Bearer ${token('operations_admin')}` },
  });

  assert.equal(res.status, 200);
  const body = await res.json() as any[];
  assert.equal(body[0].totalBudget, 250000);
  assert.equal(body[0].currentBudgetSpent, 206150);
  assert.equal(body[0].usageLimit, 5000);
});

test('a cached admin row is never served to the public list', async () => {
  const admin = await fetch(`${base}/admin`, {
    headers: { authorization: `Bearer ${token('operations_admin')}` },
  });
  assert.equal(admin.status, 200);

  const publicRes = await fetch(base);
  const body = await publicRes.json() as any[];

  assert.equal(listCalls, 2, 'the public list must not reuse the admin cache entry');
  for (const field of MARKETING_INTERNALS) {
    assert.equal(field in body[0], false, `${field} leaked through the cache`);
  }
});

test('the public and admin cache keys name their projection', async () => {
  await fetch(base);
  await fetch(`${base}/admin`, {
    headers: { authorization: `Bearer ${token('operations_admin')}` },
  });

  const keys = [...cacheKeysWritten];
  assert.ok(keys.some(k => k.startsWith('catalog:coupons:public:')), `public key missing: ${keys}`);
  assert.ok(keys.some(k => k.startsWith('catalog:coupons:admin:')), `admin key missing: ${keys}`);
  assert.ok(
    keys.every(k => k.startsWith('catalog:coupons:public:') || k.startsWith('catalog:coupons:admin:')),
    `an unnamed projection key would be shared by both lists: ${keys}`,
  );
});

test('the public list never serves a row cached before the projection existed', async () => {
  // The pre-fix key held the FULL row. Seeding it must not affect the public
  // list, because the projection is part of the key.
  cache.set('catalog:coupons:page:1:limit:20', JSON.stringify([{ ...COUPON }]));

  const res = await fetch(base);
  const body = await res.json() as any[];

  assert.equal(listCalls, 1, 'the stale full-row entry must be ignored');
  for (const field of MARKETING_INTERNALS) {
    assert.equal(field in body[0], false, `${field} leaked from a stale cache entry`);
  }
});


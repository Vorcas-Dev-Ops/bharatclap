/**
 * The provider CHECKOUT — the authorization suite for `POST /api/kit-orders`.
 *
 * The Flutter shop posts here and the endpoint did not exist, so every
 * checkout ended in a 404. The tempting fix was to grant `providers:update`
 * to ordinary providers, which would hand every partner an admin capability.
 * The endpoint is instead provider-owned, and these cases pin the properties
 * that make it safe:
 *
 *   1. Only a PROVIDER principal may place an order — an admin principal
 *      (who may read every order) may not.
 *   2. The provider id comes from the SESSION, never from the request body.
 *   3. Every price is resolved from the catalogue on the SERVER; a client
 *      that sends its own price is ignored.
 *   4. An item that is not in the catalogue cannot be ordered at all.
 *   5. A provider reads only their OWN orders.
 *   6. The route carries no admin permission, so checkout cannot be reached
 *      by widening an admin capability.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { Response } from 'express';

// The controller reaches the pool and the provider repository through module
// namespaces, so replacing the exported functions here is enough to drive it
// without a database.
const dbModule = require('../src/config/db');
const providerModule = require('../src/repositories/providerRepository');

type QueryCall = { sql: string; params: any[] };

const CATALOGUE: Record<string, { id: string; name: string; price: string; currency: string }> = {
  'acc-helmet': { id: 'acc-helmet', name: 'Safety Helmet', price: '450.00', currency: 'INR' },
  'acc-gloves': { id: 'acc-gloves', name: 'Work Gloves', price: '120.50', currency: 'INR' },
};

const installFakeDb = (overrides: { orderRows?: any[]; listRows?: any[] } = {}) => {
  const calls: QueryCall[] = [];

  dbModule.getDb = () => ({
    query: async (sql: string, params: any[] = []) => {
      calls.push({ sql, params });

      if (sql.includes('FROM catalog.accessories')) {
        const item = CATALOGUE[String(params[0])];
        return { rows: item ? [item] : [] };
      }

      if (sql.includes('INSERT INTO provider.provider_orders')) {
        return {
          rows: [
            {
              id: 'order-1',
              provider_id: params[0],
              status: 'pending',
              total_amount: params[2],
              currency: 'INR',
              items: JSON.parse(String(params[1])),
              created_at: '2026-12-11T00:00:00.000Z',
            },
          ],
        };
      }

      if (sql.includes('INSERT INTO provider.kit_orders')) {
        return { rows: [{ id: 'order-2', provider_id: params[0], kit_id: 'kit-1', status: 'pending' }] };
      }

      if (sql.includes('UPDATE provider.kit_orders')) {
        return { rows: [] };
      }

      if (sql.includes('UPDATE provider.provider_orders')) {
        return { rows: [] };
      }

      if (sql.includes('SELECT * FROM (')) {
        return { rows: overrides.listRows ?? [] };
      }

      if (sql.includes('SELECT COUNT(*)')) {
        return { rows: [{ count: String((overrides.listRows ?? []).length) }] };
      }

      return { rows: [] };
    },
  });

  return calls;
};

const captureResponse = () => {
  const state: { statusCode: number; body: any } = { statusCode: 200, body: undefined };
  const res = {
    status(code: number) {
      state.statusCode = code;
      return this;
    },
    json(body: any) {
      state.body = body;
      return this;
    },
  } as unknown as Response;
  return { res, state };
};

const APPROVED_PROVIDER = {
  id: 'provider-a',
  user_id: 'user-a',
  kyc_status: 'verified',
  onboarding_status: 'APPROVED',
};

const providerRequest = (body: any, provider: any = APPROVED_PROVIDER) => ({
  user: { _id: 'user-a', id: 'user-a', role: 'provider' },
  provider,
  body,
  headers: {} as Record<string, string>,
  params: {},
});

test('the checkout refuses a principal that is not a provider', async () => {
  const { createKitOrder } = require('../src/controllers/kitOrderController');
  installFakeDb();
  const { res, state } = captureResponse();

  await createKitOrder(
    { ...providerRequest({ items: [{ id: 'acc-helmet' }] }), user: { _id: 'adm', role: 'admin' } } as any,
    res
  );

  assert.equal(state.statusCode, 403);
  assert.equal(state.body.code, 'PROVIDER_ONLY');
});

test('the checkout refuses a provider whose application is not approved', async () => {
  const { createKitOrder } = require('../src/controllers/kitOrderController');
  installFakeDb();
  const { res, state } = captureResponse();

  await createKitOrder(
    providerRequest({ items: [{ id: 'acc-helmet' }] }, {
      ...APPROVED_PROVIDER,
      kyc_status: 'pending',
      onboarding_status: 'PENDING',
    }) as any,
    res
  );

  assert.equal(state.statusCode, 403);
  assert.equal(state.body.code, 'PROVIDER_NOT_APPROVED');
});

test('the checkout refuses an empty cart', async () => {
  const { createKitOrder } = require('../src/controllers/kitOrderController');
  installFakeDb();
  const { res, state } = captureResponse();

  await createKitOrder(providerRequest({ items: [] }) as any, res);

  assert.equal(state.statusCode, 400);
});

test('the checkout refuses an item that is not in the catalogue', async () => {
  const { createKitOrder } = require('../src/controllers/kitOrderController');
  installFakeDb();
  const { res, state } = captureResponse();

  await createKitOrder(providerRequest({ items: [{ id: 'acc-not-a-thing' }] }) as any, res);

  assert.equal(state.statusCode, 400);
  assert.equal(state.body.code, 'ITEM_UNAVAILABLE');
});

test('the checkout prices the order on the server and ignores the client price', async () => {
  const { createKitOrder } = require('../src/controllers/kitOrderController');
  const calls = installFakeDb();
  const { res, state } = captureResponse();

  await createKitOrder(
    providerRequest({
      items: [
        // The client claims the helmet costs ₹1 — it does not.
        { id: 'acc-helmet', name: 'Anything', price: 1, amount: 1, totalAmount: 1 },
        { id: 'acc-gloves', price: 0 },
      ],
      amount: 1,
      totalAmount: 1,
    }) as any,
    res
  );

  assert.equal(state.statusCode, 201);

  const insert = calls.find((c) => c.sql.includes('INSERT INTO provider.provider_orders'));
  assert.ok(insert, 'the order must be inserted into provider.provider_orders');

  // 450.00 + 120.50 = 570.50 — from the catalogue, not from the request body.
  assert.equal(insert!.params[2], '570.50');

  const storedLines = JSON.parse(String(insert!.params[1]));
  assert.equal(storedLines[0].unit_price, '450.00');
  assert.equal(storedLines[0].name, 'Safety Helmet');
  assert.equal(storedLines[1].unit_price, '120.50');
});

test('the checkout takes the provider id from the session, never from the body', async () => {
  const { createKitOrder } = require('../src/controllers/kitOrderController');
  const calls = installFakeDb();
  const { res, state } = captureResponse();

  await createKitOrder(
    providerRequest({
      items: [{ id: 'acc-helmet' }],
      provider_id: 'provider-victim',
      providerId: 'provider-victim',
    }) as any,
    res
  );

  assert.equal(state.statusCode, 201);

  const insert = calls.find((c) => c.sql.includes('INSERT INTO provider.provider_orders'));
  assert.ok(insert);
  // The session's provider, never the one the body asked for.
  assert.equal(insert!.params[0], 'provider-a');
  assert.notEqual(insert!.params[0], 'provider-victim');
});

test('the checkout writes an equipment order, not a starter-kit order', async () => {
  const { createKitOrder } = require('../src/controllers/kitOrderController');
  const calls = installFakeDb();
  const { res } = captureResponse();

  await createKitOrder(providerRequest({ items: [{ id: 'acc-helmet' }] }) as any, res);

  const insert = calls.find((c) => c.sql.includes('INSERT INTO provider.provider_orders'));
  assert.ok(insert);
  assert.match(insert!.sql, /'accessory'/);
  assert.match(insert!.sql, /provider\.provider_orders/);
});

test('an idempotency key replays the existing order instead of creating a second one', async () => {
  const { createKitOrder } = require('../src/controllers/kitOrderController');
  const calls = installFakeDb();

  // Make the replay lookup find an existing order.
  const originalQuery = dbModule.getDb;
  dbModule.getDb = () => ({
    query: async (sql: string, params: any[] = []) => {
      calls.push({ sql, params });
      if (sql.includes('SELECT * FROM provider.provider_orders')) {
        return { rows: [{ id: 'order-existing', provider_id: 'provider-a', status: 'pending' }] };
      }
      return { rows: [] };
    },
  });

  const { res, state } = captureResponse();
  await createKitOrder(
    {
      ...providerRequest({ items: [{ id: 'acc-helmet' }] }),
      headers: { 'idempotency-key': 'abc-123' },
    } as any,
    res
  );

  dbModule.getDb = originalQuery;

  assert.equal(state.statusCode, 200);
  assert.equal(state.body.replayed, true);
  assert.equal(calls.some((c) => c.sql.includes('INSERT INTO provider.provider_orders')), false);
});

test('a provider list is scoped to the provider of the session', async () => {
  const { getKitOrders } = require('../src/controllers/kitOrderController');
  const calls = installFakeDb();
  const { res } = captureResponse();

  await getKitOrders(
    {
      user: { _id: 'user-a', role: 'provider' },
      provider: { id: 'provider-a' },
      query: {},
    } as any,
    res
  );

  const listQuery = calls.find((c) => c.sql.includes('SELECT * FROM ('));
  assert.ok(listQuery);
  // The provider id is the third parameter and it is the CALLER's.
  assert.equal(listQuery!.params[2], 'provider-a');
  assert.match(listQuery!.sql, /ko\.provider_id = \$3/);
  assert.match(listQuery!.sql, /po\.provider_id = \$3/);
});

test('an admin list is not scoped to one provider', async () => {
  const { getKitOrders } = require('../src/controllers/kitOrderController');
  const calls = installFakeDb();
  const { res } = captureResponse();

  await getKitOrders({ user: { _id: 'adm', role: 'admin' }, query: {} } as any, res);

  const listQuery = calls.find((c) => c.sql.includes('SELECT * FROM ('));
  assert.ok(listQuery);
  assert.equal(listQuery!.params[2], null);
});

test('the route table keeps the checkout away from admin permissions', async () => {
  const router = require('../src/routes/kitOrderRoutes').default;

  const layers = router.stack.filter((l: any) => l.route);
  const find = (path: string, method: string) =>
    layers.find((l: any) => l.route.path === path && l.route.methods[method]);

  // Probe a middleware by CALLING it: the point is what it DECIDES, not what
  // it is called. `checkPermission(...)` produces an anonymous function, so a
  // name comparison would prove nothing. The probe awaits a tick because the
  // rate limiter resolves its store before handing control on.
  const probe = async (handler: any, user: any) => {
    const req: any = { user, headers: {}, params: {}, body: {} };
    let status = 0;
    let body: any;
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
    handler(req, res, () => {
      nextCalled = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    return { status, body, next: nextCalled };
  };

  const customer = { _id: 'u', role: 'customer' };
  const provider = { _id: 'p', role: 'provider' };
  const supportAdmin = { _id: 'a', role: 'admin', admin_role: 'support_admin', permissions: [] };
  const operationsAdmin = { _id: 'a', role: 'admin', admin_role: 'operations_admin', permissions: [] };

  const post = find('/', 'post');
  assert.ok(post, 'POST /api/kit-orders must be registered');
  const postHandlers = post.route.stack.map((s: any) => s.handle);

  // 1. A session is required: no token, no order.
  assert.equal((await probe(postHandlers[0], provider)).status, 401);

  // 2. A provider principal is admitted; a customer is not.
  assert.equal((await probe(postHandlers[1], provider)).next, true);
  assert.equal((await probe(postHandlers[1], customer)).status, 403);

  // 3. The rate limiter passes a legitimate caller through.
  assert.equal((await probe(postHandlers[2], provider)).next, true);

  // 4. There is NO admin permission on the checkout. The shared
  //    `providerOnly` admits the 'admin' ROLE as well (admin staff use the
  //    provider surfaces), so the handler itself is what refuses a non-
  //    provider principal — see the first case in this file.
  assert.equal(postHandlers.length, 4, 'protect, providerOnly, limiter and the handler — nothing else');

  const get = find('/', 'get');
  assert.ok(get);
  const getHandlers = get.route.stack.map((s: any) => s.handle);
  assert.equal((await probe(getHandlers[0], provider)).status, 401);

  const put = find('/:id', 'put');
  assert.ok(put);
  const putHandlers = put.route.stack.map((s: any) => s.handle);

  // protect → admin → checkPermission('providers','update') → handler
  assert.equal((await probe(putHandlers[0], supportAdmin)).status, 401);
  assert.equal((await probe(putHandlers[1], customer)).status, 403);
  assert.equal((await probe(putHandlers[1], supportAdmin)).next, true);

  // support_admin may READ the Starter Kit screen but may not change an
  // order: the permission gate refuses it, and operations_admin passes it.
  const refused = await probe(putHandlers[2], supportAdmin);
  assert.equal(refused.next, false);
  assert.equal(refused.status, 403);
  assert.equal((await probe(putHandlers[2], operationsAdmin)).next, true);
});

test('the admin list branch requires the Starter Kit read permission', () => {
  const { adminListGuard } = require('../src/routes/kitOrderRoutes');

  const run = (user: any) => {
    const req: any = { user, headers: {} };
    let status = 0;
    let nextCalled = false;
    const res: any = {
      status(code: number) {
        status = code;
        return this;
      },
      json() {
        return this;
      },
    };
    adminListGuard(req, res, () => {
      nextCalled = true;
    });
    return { status, next: nextCalled };
  };

  // A provider reads their OWN list — no admin permission applies.
  assert.equal(run({ _id: 'p', role: 'provider' }).next, true);

  // An admin without the Starter Kit permission is refused.
  const refused = run({ _id: 'a', role: 'admin', admin_role: 'finance_admin', permissions: [] });
  assert.equal(refused.next, false);
  assert.equal(refused.status, 403);

  // An admin holding it is admitted.
  const admitted = run({ _id: 'a', role: 'admin', admin_role: 'operations_admin', permissions: [] });
  assert.equal(admitted.next, true);
});
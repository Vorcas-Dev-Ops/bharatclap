import test, { before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import express from 'express';
import jwt from 'jsonwebtoken';
import { matchingApplicabilities } from '../src/utils/genderPolicy';

// Exercise real controllers, routers, authorization, and invalidators without
// connecting to application databases, Redis, auth services, or image storage.
const cache = new Map<string, string>();
let cacheReads = 0;
let imageWrites = 0;
let capturedQueries: { text: string; values: unknown[] }[] | undefined;
class FakeRedis {
  on() { return this; }
  subscribe() {}
  async publish() { return 0; }
  async get(key: string) { cacheReads++; return cache.get(key) ?? null; }
  async set(key: string, value: unknown) { cache.set(key, String(value)); return 'OK'; }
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
    if (!capturedQueries) throw new Error('Controller tests must not connect to a database');
    return {
      query: async (text: string, values: unknown[]) => {
        capturedQueries!.push({ text, values });
        return { rows: [] };
      },
    };
  },
});
stubModule('../src/utils/internalApi', {
  // `protect` reads the LIVE principal (role, admin_role, status,
  // token_version) through the internal auth-state endpoint, so the stub has
  // to model that record rather than just an id.
  getUserAuthState: async (id: string) => ({
    _id: id,
    id,
    role: id,
    // Role alone is not authorization: an admin principal only passes the
    // `admin` guard when it carries an assigned sub-role.
    admin_role: id === 'admin' || id === 'super_admin' ? 'super_admin' : undefined,
    status: 'active',
    token_version: 0,
    isDeleted: false,
    permissions: [],
  }),
  getLocationsBatch: async () => [],
});
stubModule('../src/utils/imageStorage', {
  processAndStoreImage: async () => { imageWrites++; return '/test-image.webp'; },
  deleteStoredImage: async () => {},
  deleteMultipleStoredImages: async () => {},
});

const { CategoryRepository } = require('../src/repositories/categoryRepository');
const { ServiceRepository } = require('../src/repositories/serviceRepository');
const { SubServiceRepository } = require('../src/repositories/subServiceRepository');
const findSubServices = SubServiceRepository.findSubServices.bind(SubServiceRepository);
const { invalidateCategoryCacheSelective, invalidateServiceCacheSelective } = require('../src/utils/cacheManager');
let categories: any[];
let services: any[];
let listCalls: any[];
let categoryListCalls: boolean[];
CategoryRepository.findAll = async (activeOnly = false) => {
  categoryListCalls.push(activeOnly);
  return categories.filter(category => !activeOnly || category.status === 'active');
};
CategoryRepository.findById = async (id: string) => categories.find(c => c.id === id || c.legacy_mongo_id === id) ?? null;
CategoryRepository.findByName = async () => null;
CategoryRepository.findBySlug = async () => null;
CategoryRepository.create = async (data: any) => {
  const category = { ...data, id: 'created-category', requires_gender_selection: data.requiresGenderSelection };
  categories.push(category);
  return category;
};
CategoryRepository.update = async (id: string, updates: any) => {
  const category = await CategoryRepository.findById(id);
  Object.assign(category, updates);
  if (updates.requires_gender_selection !== undefined) category.requiresGenderSelection = updates.requires_gender_selection;
  return category;
};
const filtered = (options: any) => services.filter(service =>
  (!options.categoryId || service.category_id === options.categoryId) &&
  (!options.serviceId || service.id === options.serviceId || service.legacy_mongo_id === options.serviceId) &&
  (options.includeInactive || service.status === 'active') &&
  (!options.gender || matchingApplicabilities(options.gender).includes(service.genderApplicability))
).slice(((options.page ?? 1) - 1) * (options.limit ?? 100), (options.page ?? 1) * (options.limit ?? 100));
ServiceRepository.findServices = async (options: any) => { listCalls.push(options); return filtered(options); };
SubServiceRepository.findSubServices = async (options: any) => {
  listCalls.push(options);
  return filtered(options).map(s => ({ id: `sub-${s.id}`, service_id: s.id, subservice_name: s.service_name }));
};
ServiceRepository.findById = async (id: string) => services.find(s => s.id === id) ?? null;
ServiceRepository.create = async (data: any) => {
  const service = { ...data, id: `created-${services.length}`, category_id: data.categoryId, gender_applicability: data.genderApplicability };
  services.push(service);
  return service;
};
ServiceRepository.update = async (id: string, updates: any) => {
  const service = await ServiceRepository.findById(id);
  for (const [key, value] of Object.entries(updates)) if (value !== undefined) service[key] = value;
  service.genderApplicability = service.gender_applicability;
  return service;
};

let server: Server;
let base: string;
const secret = 'catalog-controller-tests-only-not-a-real-secret';
const token = (role: string) => jwt.sign({ id: role }, secret);
before(async () => {
  process.env.JWT_SECRET = secret;
  process.env.INTERNAL_SERVICE_KEY = 'catalog-controller-tests-only-internal-key';
  const app = express();
  app.use(express.json());
  app.use('/services', require('../src/routes/serviceRoutes').default);
  app.use('/sub-services', require('../src/routes/subServiceRoutes').default);
  app.use('/categories', require('../src/routes/categoryRoutes').default);
  server = await new Promise<Server>(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  base = `http://127.0.0.1:${address.port}`;
});
after(async () => { if (server) await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve())); });
beforeEach(() => {
  cache.clear(); cacheReads = 0; imageWrites = 0; listCalls = []; categoryListCalls = [];
  categories = [
    { id: 'women-category', legacy_mongo_id: 'legacy-women', requiresGenderSelection: true, defaultGenderApplicability: 'women' },
    { id: 'men-category', requiresGenderSelection: true, defaultGenderApplicability: 'men' },
    { id: 'missing-category', requiresGenderSelection: true },
    { id: 'generic-category', requiresGenderSelection: false },
  ].map(category => ({ ...category, status: 'active' }));
  services = ['men', 'women', 'unisex'].map(g => ({
    id: g, legacy_mongo_id: `legacy-${g}`, service_name: g, category_id: 'women-category',
    genderApplicability: g, gender_applicability: g, status: 'active', images: [],
  }));
});
async function request(path: string, role?: string, body?: object, method = 'GET') {
  const response = await fetch(base + path, {
    method, headers: { ...(role ? { Authorization: `Bearer ${token(role)}` } : {}), 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: await response.json() as any };
}

for (const endpoint of ['/services', '/sub-services']) {
  test(`${endpoint}: invalid query representations fail before every cache lookup`, async () => {
    for (const query of ['gender=', 'gender=all', 'gender=male', 'gender=women&gender=men', 'gender[]=women', 'gender[x]=men', 'gender.value=men']) {
      const result = await request(`${endpoint}?${query}`);
      assert.equal(result.status, 400, query);
      assert.equal(cacheReads, 0);
      assert.equal(listCalls.length, 0);
    }
  });

  test(`${endpoint}: defaults, shared-only, global, non-gender, and legacy scopes`, async () => {
    cache.set(`catalog:${endpoint.slice(1)}:cat:women-category:gender:all:inactive:false`, JSON.stringify([{ id: 'unsafe-old-cache' }]));
    assert.equal((await request(`${endpoint}?category_id=legacy-women`)).body.length, 2);
    assert.equal(listCalls.at(-1).gender, 'women');
    assert.equal(listCalls.at(-1).categoryId, 'women-category');
    assert.equal((await request(`${endpoint}?category_id=women-category&gender=unisex`)).body.length, 1);
    assert.equal((await request(`${endpoint}?category_id=all`)).body.length, 3);
    assert.equal(listCalls.at(-1).gender, undefined);
    await request(`${endpoint}?category_id=generic-category`);
    assert.equal(listCalls.at(-1).gender, undefined);
  });

  test(`${endpoint}: configuration failures and missing categories never broaden scope`, async () => {
    assert.equal((await request(`${endpoint}?category_id=missing-category`)).status, 409);
    assert.equal((await request(`${endpoint}?category_id=unknown`)).status, 404);
    assert.equal(cacheReads, 0);
    assert.equal((await request(`${endpoint}?category_id=missing-category&gender=men`)).status, 200);
    assert.equal(listCalls.at(-1).gender, 'men');
  });

  test(`${endpoint}: admin all-applicability route is protected and public flags cannot bypass policy`, async () => {
    assert.equal((await request(`${endpoint}/admin?category_id=women-category`)).status, 401);
    for (const role of ['customer', 'provider']) assert.equal((await request(`${endpoint}/admin`, role)).status, 403);
    assert.equal((await request(`${endpoint}?category_id=women-category&includeInactive=true&admin=true`)).body.length, 2);
    for (const role of ['admin', 'super_admin']) {
      assert.equal((await request(`${endpoint}/admin?category_id=women-category`, role)).body.length, 3);
      assert.equal((await request(`${endpoint}/admin?category_id=missing-category`, role)).status, 200);
    }
    assert.equal((await request(`${endpoint}/admin?gender=invalid`, 'admin')).status, 400);
  });

  test(`${endpoint}: cache separates audience, pages, visibility, and trusted mode`, async () => {
    const path = `${endpoint}?category_id=women-category&limit=1`;
    const first = await request(`${path}&gender=men&page=1`);
    const second = await request(`${path}&gender=men&page=2`);
    assert.notDeepEqual(first.body, second.body);
    await request(`${path}&gender=women&page=1`);
    await request(`${path}&gender=women&page=1&includeInactive=true`);
    await request(`${endpoint}/admin?category_id=women-category&limit=1&gender=women&page=1`, 'admin');
    assert.equal(listCalls.length, 5);
    assert.deepEqual((await request(`${path}&gender=men&page=1`)).body, first.body);
    assert.equal(listCalls.length, 5);
    await invalidateCategoryCacheSelective('women-category');
    await request(`${path}&gender=men&page=1`);
    assert.equal(listCalls.length, 6);
  });
}

test('active-only categories exclude disabled entries and keep management caches separate', async () => {
  categories[0].status = 'inactive';
  cache.set('catalog:categories:gender-v2:all', JSON.stringify(categories));
  const management = await request('/categories?includeInactive=true', 'admin');
  assert.equal(management.status, 200);
  assert.equal(management.body.length, 4);
  const customer = await request('/categories?activeOnly=true');
  assert.equal(customer.status, 200);
  assert.deepEqual(customer.body.map((category: { id: string }) => category.id), categories.slice(1).map(category => category.id));
  assert.deepEqual(categoryListCalls, [false, true]);
  assert.deepEqual((await request('/categories?activeOnly=true')).body, customer.body);
  assert.deepEqual((await request('/categories')).body, management.body);
  assert.deepEqual(categoryListCalls, [false, true]);
});

test('category toggles invalidate both active-only and management category caches', async () => {
  await request('/categories?activeOnly=true');
  await request('/categories?includeInactive=true', 'admin');
  const disabled = await request('/categories/generic-category', 'admin', { status: 'inactive' }, 'PUT');
  assert.equal(disabled.status, 200);
  assert.equal((await request('/categories?activeOnly=true')).body.length, 3);
  const management = await request('/categories?includeInactive=true', 'admin');
  assert.equal(management.body.length, 4);
  assert.equal(management.body.find((category: { id: string }) => category.id === 'generic-category').status, 'inactive');
  assert.deepEqual(categoryListCalls, [true, false, true, false]);
  const enabled = await request('/categories/generic-category', 'admin', { status: 'active' }, 'PUT');
  assert.equal(enabled.status, 200);
  assert.equal((await request('/categories?activeOnly=true')).body.length, 4);
});

test('subservice SQL requires active, undeleted parents before pagination and preserves inactive management reads', async () => {
  capturedQueries = [];
  try {
    for (const scope of [{}, { categoryId: 'category' }, { serviceId: 'service' }]) {
      await findSubServices({ ...scope, page: 2, limit: 8 });
      const { text, values }: { text: string; values: unknown[] } = capturedQueries.at(-1)!;
      for (const predicate of ["ss.status = 'active'", "s.status = 'active'", "c.status = 'active'", 'c.deleted_at IS NULL']) {
        assert.ok(text.includes(`AND ${predicate}`), `Missing visibility predicate: ${predicate}`);
        assert.ok(text.indexOf(`AND ${predicate}`) < text.lastIndexOf('LIMIT'));
      }
      assert.match(text, /ss\.deleted_at IS NULL/);
      assert.match(text, /\bs\.deleted_at IS NULL/);
      assert.deepEqual(values.slice(-2), [8, 8]);
    }
    await findSubServices({ includeInactive: true });
    const { text } = capturedQueries.at(-1)!;
    assert.doesNotMatch(text, /\b(?:ss|s|c)\.status = 'active'/);
    assert.match(text, /ss\.deleted_at IS NULL/);
    assert.match(text, /\bs\.deleted_at IS NULL/);
  } finally {
    capturedQueries = undefined;
  }
});

test('recent subservices bypass caches created before parent visibility filtering', async () => {
  cache.set('catalog:version', '1');
  cache.set('catalog:subservices:gender-v2:v1:srv:all:cat:all:loc:all:gender:all:inactive:false:admin:false:page:1:limit:8', JSON.stringify([{ id: 'disabled-parent-item' }]));
  const result = await request('/sub-services?limit=8');
  assert.equal(result.status, 200);
  assert.equal(listCalls.length, 1);
  assert.equal(result.body.some((item: { id: string }) => item.id === 'disabled-parent-item'), false);
  assert.deepEqual((await request('/sub-services?limit=8')).body, result.body);
  assert.equal(listCalls.length, 1);
});

test('direct subservice scope does not apply an unrelated category default', async () => {
  assert.equal((await request('/sub-services?service_id=legacy-men&category_id=women-category')).body.length, 1);
  assert.equal(listCalls.at(-1).gender, undefined);
  assert.equal((await request('/sub-services?service_id=men&category_id=women-category&gender=women')).body.length, 0);
  assert.equal((await request('/sub-services?service_id=all&category_id=women-category')).body.length, 2);
});

test('creation uses configured defaults and accepts both aliases plus legacy write normalization', async () => {
  for (const [category_id, expected] of [['women-category', 'women'], ['men-category', 'men'], ['generic-category', 'men']]) {
    const result = await request('/services', 'admin', { category_id, service_name: 'New' }, 'POST');
    assert.equal(result.status, 201);
    assert.equal(result.body.genderApplicability, expected);
  }
  for (const field of ['genderApplicability', 'gender_applicability']) {
    for (const value of ['men', 'women', 'unisex', 'male', 'female']) {
      const result = await request('/services', 'admin', { category_id: 'missing-category', service_name: 'Explicit', [field]: value }, 'POST');
      assert.equal(result.status, 201);
      assert.equal(result.body.genderApplicability, value === 'male' ? 'men' : value === 'female' ? 'women' : value);
    }
  }
  assert.equal((await request('/services', 'admin', { category_id: 'missing-category' }, 'POST')).status, 409);
});

test('updates persist all three values and omission preserves them during unrelated edits and category moves', async () => {
  for (const gender of ['men', 'women', 'unisex']) {
    assert.equal((await request('/services/men', 'admin', { genderApplicability: gender }, 'PUT')).body.genderApplicability, gender);
    assert.equal((await request('/services/men', 'admin', { description: 'Changed', category_id: 'men-category' }, 'PUT')).body.genderApplicability, gender);
  }
});

test('invalid writes and conflicting aliases reject before image side effects', async () => {
  for (const [path, method] of [['/services', 'POST'], ['/services/men', 'PUT']]) {
    for (const gender of ['', null, 'both', []]) {
      assert.equal((await request(path, 'admin', { category_id: 'women-category', genderApplicability: gender, images: ['data:image/png;base64,test'] }, method)).status, 400);
    }
    assert.equal((await request(path, 'admin', { category_id: 'women-category', genderApplicability: 'women', gender_applicability: 'men', images: ['data:image/png;base64,test'] }, method)).status, 400);
  }
  assert.equal(imageWrites, 0);
});

test('category configuration round-trips and changes no saved service applicability', async () => {
  const before = services.map(s => s.genderApplicability);
  const result = await request('/categories/women-category', 'admin', { requiresGenderSelection: true, defaultGenderApplicability: 'men' }, 'PUT');
  assert.equal(result.status, 200);
  assert.equal(result.body.defaultGenderApplicability, 'men');
  await request('/categories/women-category', 'admin', { name: 'A misleading Women Salon name' }, 'PUT');
  assert.equal(categories[0].defaultGenderApplicability, 'men');
  assert.deepEqual(services.map(s => s.genderApplicability), before);
  assert.equal((await request('/categories', 'admin', { name: 'New', requiresGenderSelection: true }, 'POST')).status, 409);
  assert.equal((await request('/categories', 'admin', { name: 'New', requiresGenderSelection: true, defaultGenderApplicability: 'unisex' }, 'POST')).body.defaultGenderApplicability, 'unisex');
});

test('service edits and category defaults invalidate both cached list families', async () => {
  await request('/services?category_id=women-category');
  await request('/sub-services?category_id=women-category');
  await request('/services/men', 'admin', { genderApplicability: 'unisex' }, 'PUT');
  assert.equal((await request('/services?category_id=women-category')).body.length, 3);
  assert.equal((await request('/sub-services?category_id=women-category')).body.length, 3);
  await request('/categories/women-category', 'admin', { defaultGenderApplicability: 'men' }, 'PUT');
  assert.equal((await request('/services?category_id=women-category')).body.length, 2);
  assert.equal((await request('/sub-services?category_id=women-category')).body.length, 2);
  await invalidateServiceCacheSelective('men', 'women-category');
  assert.equal([...cache.keys()].some(key => key.startsWith('catalog:subservices:')), false);
});

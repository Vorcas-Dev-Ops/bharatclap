import test from 'node:test';
import assert from 'node:assert/strict';
import { GENDER_APPLICABILITIES, applicabilityLabel, configuredAudience, initialServiceApplicability, matchesAudience, audienceCacheKey, resolveCatalogCategory, fetchAudienceCatalog } from './genderApplicability.ts';

const women = { requiresGenderSelection: true, defaultGenderApplicability: 'women' };
const men = { requiresGenderSelection: true, defaultGenderApplicability: 'men' };

test('new services use only explicit category configuration', () => {
  assert.equal(initialServiceApplicability(null, women), 'women');
  assert.equal(initialServiceApplicability(null, men), 'men');
  assert.equal(initialServiceApplicability(null, { ...women, defaultGenderApplicability: 'unisex' }), 'unisex');
  assert.equal(initialServiceApplicability(null, { requiresGenderSelection: true, name: 'Women Salon' }), '');
  assert.equal(initialServiceApplicability(null, { name: 'Women Salon' }), 'men');
  assert.equal(configuredAudience({ ...women, name: 'Men renamed category' }), 'women');
  assert.equal(configuredAudience({ ...women, requiresGenderSelection: false }), undefined);
});

test('saved applicability wins over renamed categories, moves, and default changes', () => {
  for (const value of GENDER_APPLICABILITIES) {
    for (const category of [women, men, { requiresGenderSelection: false }]) {
      assert.equal(initialServiceApplicability({ genderApplicability: value }, category), value);
      assert.equal(initialServiceApplicability({ gender_applicability: value }, category), value);
    }
  }
  assert.equal(initialServiceApplicability({}, women), '');
});

test('audience switches include shared services and use distinct cache entries', () => {
  const expected = { men: ['men', 'unisex'], women: ['women', 'unisex'], unisex: ['unisex'] };
  for (const audience of GENDER_APPLICABILITIES) {
    assert.deepEqual(GENDER_APPLICABILITIES.filter(value => matchesAudience(value, audience)), expected[audience]);
  }
  assert.equal(new Set([undefined, ...GENDER_APPLICABILITIES].map(g => audienceCacheKey('category', g))).size, 4);
  assert.notEqual(audienceCacheKey('a', 'women'), audienceCacheKey('b', 'women'));
});

test('beauty category scope uses explicit IDs, never names, slugs, or an all fallback', () => {
  const categories = [
    { id: 'canonical-w', legacy_mongo_id: 'legacy-w', name: 'Men misleading name', slug: 'women-salon' },
    { _id: 'canonical-m', name: 'Women misleading name' },
    { id: 'inactive', status: 'inactive' },
  ];
  assert.equal(resolveCatalogCategory(categories, 'canonical-w'), categories[0]);
  assert.equal(resolveCatalogCategory(categories, 'legacy-w'), categories[0]);
  assert.equal(resolveCatalogCategory(categories, 'canonical-m'), categories[1]);
  for (const id of [undefined, '', 'all', 'unknown', 'women-salon', 'Men misleading name', 'inactive']) {
    assert.equal(resolveCatalogCategory(categories, id), undefined);
  }
});

test('provider catalog requests refetch every audience with explicit scope and no browser cache', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url: new URL(url, 'https://catalog.example'), options });
    return { ok: true, json: async () => ({ data: [{ id: 'shared', genderApplicability: 'unisex' }] }) };
  });
  for (const audience of ['women', 'men', 'unisex', 'women']) {
    const items = await fetchAudienceCatalog('/api', { categoryId: 'category' }, audience);
    assert.equal(items[0].id, 'shared');
  }
  assert.equal(calls.length, 4);
  assert.deepEqual(calls.map(call => call.url.searchParams.get('gender')), ['women', 'men', 'unisex', 'women']);
  for (const call of calls) {
    assert.equal(call.url.pathname, '/api/services');
    assert.equal(call.url.searchParams.get('category_id'), 'category');
    assert.equal(call.options.cache, 'no-store');
  }
});

test('provider subservices retain direct service scope and optional explicit audience', async (t) => {
  const urls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    urls.push(new URL(url, 'https://catalog.example'));
    return { ok: true, json: async () => [] };
  });
  for (const audience of [undefined, 'men', 'women', 'unisex']) {
    await fetchAudienceCatalog('/api', { serviceId: 'service' }, audience);
    const url = urls.at(-1);
    assert.equal(url.pathname, '/api/sub-services');
    assert.equal(url.searchParams.get('service_id'), 'service');
    assert.equal(url.searchParams.has('category_id'), false);
    assert.equal(url.searchParams.get('gender'), audience ?? null);
  }
  await fetchAudienceCatalog('/api', { categoryId: 'non-gender' });
  assert.equal(urls.at(-1).searchParams.has('gender'), false);
});

test('provider catalog loader fails closed on missing scope and server errors', async (t) => {
  const request = t.mock.method(globalThis, 'fetch', async () => ({
    ok: false, json: async () => ({ message: 'Category default is not configured' }),
  }));
  for (const scope of [{ categoryId: '' }, { categoryId: 'all' }, { serviceId: '' }, { serviceId: 'all' }]) {
    await assert.rejects(fetchAudienceCatalog('/api', scope), /Select a catalog scope/);
  }
  assert.equal(request.mock.callCount(), 0);
  await assert.rejects(fetchAudienceCatalog('/api', { categoryId: 'category' }), /default is not configured/);
  assert.equal(request.mock.callCount(), 1);
});

test('provider catalog loader forwards cancellation on scope changes', async (t) => {
  const controller = new AbortController();
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    assert.equal(options.signal, controller.signal);
    return new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => {
      reject(new DOMException('Aborted', 'AbortError'));
    }, { once: true }));
  });
  const pending = fetchAudienceCatalog('/api', { categoryId: 'category' }, 'women', controller.signal);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
});

test('admin labels distinguish all three values', () => {
  assert.deepEqual(GENDER_APPLICABILITIES.map(applicabilityLabel), ['Men Only', 'Women Only', 'Unisex']);
  assert.equal(applicabilityLabel(undefined), 'Not configured');
});

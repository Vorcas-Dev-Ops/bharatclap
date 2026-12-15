import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Pool, PoolClient } from 'pg';
import { creationApplicability, GENDER_APPLICABILITIES } from '../src/utils/genderPolicy';

// Never load application connection configuration or dotenv in this suite.
function authorizeTestDatabase(url: string | undefined, consent: string | undefined): string {
  assert.ok(url, 'CATALOG_TEST_DATABASE_URL must explicitly designate a disposable database');
  assert.equal(consent, 'disposable-test-database', 'CATALOG_TEST_DATABASE_ALLOW_WRITE must authorize disposable-test-database');
  const parsed = new URL(url);
  assert.ok(['postgres:', 'postgresql:'].includes(parsed.protocol));
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname), 'Only loopback test databases are permitted');
  assert.ok(['/bharatclap_migration_test', '/bharatclap_catalog_gender_test'].includes(parsed.pathname), 'Database name is not an authorized disposable test target');
  assert.equal(parsed.search, '', 'Connection overrides are forbidden');
  assert.equal(parsed.hash, '');
  assert.notEqual(process.env.NODE_ENV, 'production');
  assert.notEqual(process.env.APP_ENV, 'production');
  return url;
}

test('SQL safety gate rejects absent, application, remote, and overridden targets', () => {
  const consent = 'disposable-test-database';
  for (const url of [undefined, 'postgresql://localhost/bharatclap', 'postgresql://remote/bharatclap_migration_test', 'postgresql://localhost/bharatclap_migration_test?host=remote']) {
    assert.throws(() => authorizeTestDatabase(url, consent));
  }
  assert.throws(() => authorizeTestDatabase('postgresql://localhost/bharatclap_migration_test', undefined));
});

const configured = process.env.CATALOG_TEST_DATABASE_URL;
const required = process.env.CATALOG_SQL_TEST_REQUIRED === 'true' || process.env.CI === 'true';

test('real PostgreSQL: migration preservation, defaults, transactions, and audience SQL', {
  skip: !configured && !required ? 'Set CATALOG_TEST_DATABASE_URL and CATALOG_TEST_DATABASE_ALLOW_WRITE for disposable PostgreSQL verification' : false,
}, async t => {
  const connectionString = authorizeTestDatabase(configured, process.env.CATALOG_TEST_DATABASE_ALLOW_WRITE);
  const pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 5000 });
  let client: PoolClient | undefined;
  try {
    client = await pool.connect();
    const sql = client.query.bind(client);
    const identity = await sql('SELECT current_database() AS name');
    assert.equal(identity.rows[0].name, new URL(connectionString).pathname.slice(1), 'Server must independently confirm the disposable database identity');
    assert.ok((await sql("SELECT to_regclass('catalog.subservice_option_groups') AS table_name")).rows[0].table_name, 'Apply the real migrations first');
    await sql('BEGIN');
    await sql("SET LOCAL lock_timeout = '5s'");
    await sql("SET LOCAL statement_timeout = '15s'");

    // Real repository transactions become nested savepoints on this one test
    // connection; the outer rollback removes all fixtures and rehearsal DDL.
    const transactionClient = {
      query: (text: string, values?: any[]) => {
        const control: Record<string, string> = {
          BEGIN: 'SAVEPOINT repository_transaction',
          COMMIT: 'RELEASE SAVEPOINT repository_transaction',
          ROLLBACK: 'ROLLBACK TO SAVEPOINT repository_transaction',
        };
        return sql(control[text] ?? text, values);
      },
      release: () => {},
    };
    const testPool = { query: sql, connect: async () => transactionClient };
    const dbModule = require.resolve('../src/config/db');
    require.cache[dbModule] = { id: dbModule, filename: dbModule, loaded: true, exports: { getDb: () => testPool } } as NodeModule;
    const { CategoryRepository } = require('../src/repositories/categoryRepository') as typeof import('../src/repositories/categoryRepository');
    const { ServiceRepository } = require('../src/repositories/serviceRepository') as typeof import('../src/repositories/serviceRepository');
    const { SubServiceRepository } = require('../src/repositories/subServiceRepository') as typeof import('../src/repositories/subServiceRepository');

    const snapshot = async () => (await sql('SELECT id, gender_applicability FROM catalog.services ORDER BY id')).rows;
    const columnSnapshot = async () => (await sql("SELECT table_name, column_name, column_default, data_type, is_nullable FROM information_schema.columns WHERE table_schema = 'catalog' ORDER BY table_name, ordinal_position")).rows;
    const seedNames = ['Facial & Skin Care', 'Hair Spa & Treatment', 'Waxing & Pedicure'];
    await t.test('097 preserves every service ID/value, schema columns, default, and named women-only seeds', async () => {
      const before = await snapshot();
      assert.ok(before.length > 0, 'Migration fixtures must not be empty');
      assert.ok(before.every(row => ['men', 'women'].includes(row.gender_applicability)), 'Rehearsal requires a fresh migrated test database without unisex data');
      const columns = await columnSnapshot();
      await sql("ALTER TABLE catalog.services DROP CONSTRAINT services_gender_applicability_check; ALTER TABLE catalog.services ADD CONSTRAINT services_gender_applicability_check CHECK (gender_applicability IN ('men', 'women'))");
      const seedsBefore = (await sql('SELECT service_name, gender_applicability FROM catalog.services WHERE service_name = ANY($1) ORDER BY service_name', [seedNames])).rows;
      assert.equal(seedsBefore.length, 3);
      assert.ok(seedsBefore.every(row => row.gender_applicability === 'women'));
      await sql(readFileSync(resolve(__dirname, '../../migrations/097_catalog_gender_applicability.sql'), 'utf8'));
      assert.deepEqual(await snapshot(), before);
      assert.deepEqual(await columnSnapshot(), columns);
      assert.deepEqual((await sql('SELECT service_name, gender_applicability FROM catalog.services WHERE service_name = ANY($1) ORDER BY service_name', [seedNames])).rows, seedsBefore);
      t.diagnostic(`Migration preserved ${before.length} existing service IDs/applicability values and all three named women-only services`);
    });

    const women = await CategoryRepository.create({ name: 'Gender SQL Women fixture', slug: 'gender-sql-women', description: 'Disposable fixture', requiresGenderSelection: true, defaultGenderApplicability: 'women' });
    const men = await CategoryRepository.create({ name: 'Gender SQL Men fixture', slug: 'gender-sql-men', description: 'Disposable fixture', requiresGenderSelection: true, defaultGenderApplicability: 'men' });
    await sql('UPDATE catalog.categories SET legacy_mongo_id = $1 WHERE id = $2', ['gender-sql-legacy-category', women.id]);
    const serviceIds: Record<string, string> = {};
    const subIds: Record<string, string> = {};
    for (const [index, gender] of GENDER_APPLICABILITIES.entries()) {
      const service = await ServiceRepository.create({ categoryId: women.id, serviceName: `Gender SQL ${gender}`, description: 'Fixture', basePrice: 100, duration: 30, genderApplicability: gender });
      serviceIds[gender] = service.id;
      await sql("UPDATE catalog.services SET legacy_mongo_id = $1, created_at = '2020-01-01'::timestamptz + $2 * interval '1 day' WHERE id = $3", [`gender-sql-${gender}`, index, service.id]);
      const sub = await sql("INSERT INTO catalog.subservices (service_id, subservice_name, description, base_price, duration, tax_regime, created_at) VALUES ($1, $2, 'Fixture', 100, 30, 'STANDARD_TCS', '2020-01-01'::timestamptz + $3 * interval '1 day') RETURNING id", [service.id, `Gender SQL ${gender}`, index]);
      subIds[gender] = sub.rows[0].id;
    }

    await t.test('all audiences filter services and parent-scoped subservices before pagination', async () => {
      for (const categoryId of [women.id, 'gender-sql-legacy-category']) {
        for (const gender of GENDER_APPLICABILITIES) {
          const allowed = gender === 'unisex' ? ['unisex'] : ['unisex', gender];
          const services = await ServiceRepository.findServices({ categoryId, gender });
          assert.deepEqual(services.map(row => row.id), allowed.map(value => serviceIds[value]));
          const subs = await SubServiceRepository.findSubServices({ categoryId, gender });
          assert.deepEqual(subs.map(row => row.id), allowed.map(value => subIds[value]));
          for (let page = 1; page <= allowed.length + 1; page++) {
            assert.deepEqual((await ServiceRepository.findServices({ categoryId, gender, page, limit: 1 })).map(row => row.id), services.slice(page - 1, page).map(row => row.id));
            assert.deepEqual((await SubServiceRepository.findSubServices({ categoryId, gender, page, limit: 1 })).map(row => row.id), subs.slice(page - 1, page).map(row => row.id));
          }
        }
      }
      assert.equal((await ServiceRepository.findServices({ categoryId: women.id })).length, 3);
      assert.equal((await SubServiceRepository.findSubServices({ categoryId: women.id })).length, 3);
      assert.equal((await SubServiceRepository.findSubServices({ serviceId: 'gender-sql-men', categoryId: women.id })).length, 1);
      assert.equal((await SubServiceRepository.findSubServices({ serviceId: serviceIds.men, gender: 'women' })).length, 0);
      assert.equal((await ServiceRepository.findServices({ categoryId: 'unknown-category' })).length, 0);
      assert.equal((await SubServiceRepository.findSubServices({ categoryId: 'unknown-category' })).length, 0);
    });

    await t.test('subservice visibility follows parent status and deletion before pagination', async () => {
      const allIds = ['unisex', 'women', 'men'].map(gender => subIds[gender]);
      const scenarios = [
        { table: 'subservices', id: subIds.unisex, category: false },
        { table: 'services', id: serviceIds.unisex, category: false },
        { table: 'categories', id: women.id, category: true },
      ];
      for (const scenario of scenarios) {
        for (const deleted of [false, true]) {
          await sql('SAVEPOINT visibility_fixture');
          try {
            await sql(`UPDATE catalog.${scenario.table} SET ${deleted ? 'deleted_at = NOW()' : "status = 'inactive'"} WHERE id = $1`, [scenario.id]);
            const expected = scenario.category ? [] : allIds.slice(1);
            for (const scope of [{ subserviceIds: allIds }, { categoryId: women.id }, { categoryId: 'gender-sql-legacy-category' }]) {
              const result = await SubServiceRepository.findSubServices(scope);
              assert.deepEqual(result.map(row => row.id), expected, `${scenario.table}: ${deleted ? 'deleted' : 'inactive'}`);
              for (let page = 1; page <= expected.length + 1; page++) {
                const paged = await SubServiceRepository.findSubServices({ ...scope, page, limit: 1 });
                assert.deepEqual(paged.map(row => row.id), expected.slice(page - 1, page));
              }
            }
            assert.deepEqual(await SubServiceRepository.findSubServices({ serviceId: serviceIds.unisex }), []);
            const management = await SubServiceRepository.findSubServices({ categoryId: women.id, includeInactive: true });
            assert.deepEqual(management.map(row => row.id), deleted && !scenario.category ? allIds.slice(1) : allIds);
          } finally {
            await sql('ROLLBACK TO SAVEPOINT visibility_fixture');
            await sql('RELEASE SAVEPOINT visibility_fixture');
          }
          assert.deepEqual((await SubServiceRepository.findSubServices({ categoryId: women.id })).map(row => row.id), allIds);
        }
      }
    });

    await t.test('defaults round-trip via UUID settings and batched reads without rewriting services', async () => {
      assert.equal((await CategoryRepository.findById('gender-sql-legacy-category'))?.defaultGenderApplicability, 'women');
      assert.equal((await CategoryRepository.findAll()).find(row => row.id === men.id)?.defaultGenderApplicability, 'men');
      assert.equal((await CategoryRepository.findByIds([women.id, men.id])).length, 2);
      const setting = (await sql('SELECT value FROM catalog.platform_settings WHERE key = $1', [`category_gender_default:${women.id}`])).rows[0];
      assert.deepEqual(setting.value, { defaultGenderApplicability: 'women' });
      for (const category of [women, men]) {
        const value = creationApplicability(undefined, category);
        const created = await ServiceRepository.create({ categoryId: category.id, serviceName: `Default ${value}`, description: 'Fixture', basePrice: 100, duration: 30, genderApplicability: value });
        assert.equal(created.genderApplicability, value);
      }
      const before = await snapshot();
      await CategoryRepository.update('gender-sql-legacy-category', { defaultGenderApplicability: 'men', name: 'Renamed misleading Women fixture' });
      await CategoryRepository.update(women.id, { description: 'Unrelated edit' });
      assert.equal((await CategoryRepository.findById(women.id))?.defaultGenderApplicability, 'men');
      assert.deepEqual(await snapshot(), before);
    });

    await t.test('saved values survive edits and moves; explicit writes persist all three values', async () => {
      for (const gender of GENDER_APPLICABILITIES) {
        await ServiceRepository.update(serviceIds[gender], { description: 'Unrelated', gender_applicability: undefined, category_id: men.id });
        assert.equal((await ServiceRepository.findById(serviceIds[gender]))?.genderApplicability, gender);
        await ServiceRepository.update(serviceIds[gender], { category_id: women.id });
        await ServiceRepository.update(serviceIds.men, { gender_applicability: gender });
        assert.equal((await ServiceRepository.findById(serviceIds.men))?.genderApplicability, gender);
      }
      await sql('SAVEPOINT invalid_gender');
      await assert.rejects(sql("UPDATE catalog.services SET gender_applicability = 'all' WHERE id = $1", [serviceIds.men]), { code: '23514' });
      await sql('ROLLBACK TO SAVEPOINT invalid_gender');
    });

    await t.test('settings failures roll back both category toggle and category creation', async () => {
      await sql(`CREATE FUNCTION pg_temp.reject_gender_setting() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'deliberate settings failure'; END $$`);
      await sql(`CREATE TRIGGER gender_test_setting_failure BEFORE INSERT OR UPDATE ON catalog.platform_settings FOR EACH ROW EXECUTE FUNCTION pg_temp.reject_gender_setting()`);
      const before = await CategoryRepository.findById(women.id);
      await assert.rejects(CategoryRepository.update(women.id, { requiresGenderSelection: false, defaultGenderApplicability: 'unisex' }), /deliberate settings failure/);
      assert.equal((await CategoryRepository.findById(women.id))?.requiresGenderSelection, before?.requiresGenderSelection);
      assert.equal((await CategoryRepository.findById(women.id))?.defaultGenderApplicability, before?.defaultGenderApplicability);
      await assert.rejects(CategoryRepository.create({ name: 'Must roll back', description: 'Fixture', requiresGenderSelection: true, defaultGenderApplicability: 'women' }), /deliberate settings failure/);
      assert.equal((await sql("SELECT id FROM catalog.categories WHERE name = 'Must roll back'")).rowCount, 0);
    });
  } finally {
    if (client) {
      await client.query('ROLLBACK');
      client.release();
    }
    await pool.end();
  }
});

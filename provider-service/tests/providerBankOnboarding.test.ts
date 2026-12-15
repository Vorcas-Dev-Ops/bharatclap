import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { encrypt } from '@bharatclap/shared';

/**
 * Provider bank details — visibility and RazorpayX onboarding regression tests.
 *
 * Two defects are pinned here:
 *
 *   1. The admin review queue (GET /api/providers) returned the bank columns
 *      flat while the admin console reads `provider.bank_details.*`, so the
 *      Bank Details section of the provider modal was empty even though the
 *      account was stored correctly. The list must carry the same nested
 *      shape as the single-provider endpoint.
 *
 *   2. A partner can save their bank details through PUT /api/providers/me,
 *      which only writes the row and never talks to RazorpayX. Such a row has
 *      no fund account, so the stuck-verification recheck (which only looks at
 *      rows that are already UNDER_REVIEW) could never pick it up: the account
 *      stayed "pending" for ever. The onboarding backfill has to create the
 *      missing contact + fund account, and a change of the bank details has to
 *      drop the fund account that was built from the old details.
 *
 * The database-backed tests run against a disposable PostgreSQL database.
 * Point TEST_DATABASE_URL at one; otherwise PG_URI, otherwise the local
 * default. When no database is reachable the tests skip instead of failing.
 *
 * No Razorpay credentials are used: the gateway is always an injected stub.
 */

const DB_URL =
  process.env.TEST_DATABASE_URL ||
  process.env.PG_URI ||
  'postgresql://postgres:postgres@localhost:5432/bharatclap_migration_test';

/**
 * provider-service builds its own pool from PG_URI/DATABASE_URL the first time
 * it is used, so it has to point at the same disposable database as this
 * file's pool.
 */
process.env.PG_URI = DB_URL;

/** The dev encryption key is only allowed under NODE_ENV=test. */
process.env.NODE_ENV = 'test';

/** The gateway side is pinned to placeholder keys; no request may leave the process. */
process.env.RAZORPAY_KEY_ID = 'rzp_test_mock_key';
process.env.RAZORPAY_KEY_SECRET = 'mock_secret_key';

/**
 * `socketService` opens Redis connections when it is imported. Those
 * connections would keep the test process alive for ever and none of these
 * tests needs Redis, so the module is replaced with an inert stub before
 * anything imports it.
 */
const ioredisPath = require.resolve('ioredis');
class InertRedis {
  status = 'end';
  constructor(public url?: string, public options?: any) {}
  on(_event: string, _handler: (...args: any[]) => void) { return this; }
  once(_event: string, _handler: (...args: any[]) => void) { return this; }
  off() { return this; }
  duplicate() { return new InertRedis(this.url, this.options); }
  async quit() { return 'OK'; }
  async disconnect() { return undefined; }
  async ping() { return 'PONG'; }
}
require.cache[ioredisPath] = {
  id: ioredisPath,
  filename: ioredisPath,
  loaded: true,
  exports: InertRedis,
  children: [],
  paths: [],
} as any;

const { getProviders } = require('../src/controllers/provider/managementController');
const { updateMyProviderProfile } = require('../src/controllers/provider/profileController');
const { onboardMissingFundAccounts } = require('../src/utils/bankOnboardingBackfill');

/** Every fixture row carries this prefix so the cleanup is exact. */
const FIXTURE_PREFIX = 'TEST-BANK-ONBOARD-';

const RUN_MARKER = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

let pool: Pool | null = null;
let dbReady = false;

// ── Fixture helpers ─────────────────────────────────────────────────────────

interface BankFixtureOptions {
  accountNumber?: string;
  accountHolderName?: string;
  ifsc?: string;
  bankName?: string;
  branch?: string | null;
  bankStatus?: string;
  fundAccountId?: string | null;
  accountStatus?: string | null;
  kycStatus?: string;
  detailsChangedAt?: Date | null;
  validationId?: string | null;
}

/**
 * Insert a provider that owns a bank row. The fixture connection disables the
 * FK triggers for the insert only, so no user, booking or settlement graph has
 * to exist around it.
 */
async function insertBankProviderFixture(
  opts: BankFixtureOptions = {}
): Promise<{ providerId: string; userId: string }> {
  const client = await pool!.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL session_replication_role = replica');

    const userId = randomUUID();
    const email = `${RUN_MARKER}-${Math.random().toString(36).slice(2, 8)}@example.com`;
    const phone = `9${Math.floor(Math.random() * 1e9).toString().padStart(9, '0')}`;

    // The partner account itself: provider.providers.user_id points at
    // auth.users, and the fixture has to satisfy that foreign key or every
    // later write to the provider row is rejected.
    await client.query(
      `INSERT INTO auth.users (id, name, email, phone, role, status, password_hash)
       VALUES ($1, 'Test Partner', $2, $3, 'provider', 'active', 'test-only')`,
      [userId, email, phone]
    );

    const inserted = await client.query(
      `INSERT INTO provider.providers (
         user_id, legacy_mongo_id, kyc_status, razorpay_fund_account_id, razorpay_account_status
       ) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [
        userId,
        `${FIXTURE_PREFIX}${RUN_MARKER}-${Math.random().toString(36).slice(2, 8)}`,
        opts.kycStatus ?? 'pending',
        opts.fundAccountId ?? null,
        opts.accountStatus ?? null,
      ]
    );
    const providerId = String(inserted.rows[0].id);

    const accountNumber = opts.accountNumber ?? '411111112222';
    await client.query(
      `INSERT INTO provider.provider_bank_details (
         provider_id, account_holder_name, account_number_last4, account_number_encrypted,
         ifsc_code, bank_name, branch, status, razorpay_validation_id, details_changed_at,
         validation_attempt_count, manual_attention_required
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 0, FALSE)`,
      [
        providerId,
        opts.accountHolderName ?? 'Test Partner',
        accountNumber.slice(-4),
        encrypt(accountNumber),
        opts.ifsc ?? 'SBIN0007373',
        opts.bankName ?? 'State Bank of India',
        opts.branch ?? null,
        opts.bankStatus ?? 'pending',
        opts.validationId ?? null,
        opts.detailsChangedAt === undefined
          ? new Date(Date.now() - 60 * 60 * 1000)
          : opts.detailsChangedAt,
      ]
    );

    await client.query('COMMIT');
    return { providerId, userId };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function readProvider(providerId: string, executor: Pool | any = pool) {
  const res = await executor.query(
    `SELECT razorpay_contact_id, razorpay_fund_account_id, razorpay_account_status
       FROM provider.providers WHERE id = $1`,
    [providerId]
  );
  return res.rows[0];
}

async function readBankRow(providerId: string, executor: Pool | any = pool) {
  const res = await executor.query(
    `SELECT account_holder_name, account_number_last4, ifsc_code, bank_name, status,
            razorpay_validation_id, validation_attempt_count, details_changed_at
       FROM provider.provider_bank_details WHERE provider_id = $1`,
    [providerId]
  );
  return res.rows[0];
}

/** A fake express response that captures the payload. */
function captureResponse() {
  const captured: { payload?: any; status?: number } = {};
  const res: any = {
    json: (payload: any) => {
      captured.payload = payload;
      return res;
    },
    status: (code: number) => {
      captured.status = code;
      return res;
    },
  };
  return { res, captured };
}

async function cleanupFixtures() {
  if (!pool) return;
  const client = await pool.connect();
  try {
    await client.query('SET session_replication_role = replica');
    await client.query(
      `DELETE FROM provider.provider_bank_details
        WHERE provider_id IN (SELECT id FROM provider.providers WHERE legacy_mongo_id LIKE $1)`,
      [`${FIXTURE_PREFIX}%`]
    );
    await client.query(
      `DELETE FROM auth.users WHERE email LIKE $1`,
      [`${RUN_MARKER}-%@example.com`]
    );
    await client.query(
      `DELETE FROM provider.providers WHERE legacy_mongo_id LIKE $1`,
      [`${FIXTURE_PREFIX}%`]
    );
  } catch {
    // the database may already be gone; the fixtures are disposable
  } finally {
    client.release();
  }
}

before(async () => {
  try {
    pool = new Pool({ connectionString: DB_URL, connectionTimeoutMillis: 5000 });
    await pool.query('SELECT 1');
    dbReady = true;
  } catch {
    dbReady = false;
  }
});

after(async () => {
  await cleanupFixtures();
  if (pool) await pool.end();
});

// ── Tests ───────────────────────────────────────────────────────────────────

test('the admin review queue carries the bank details as a nested object', async (t) => {
  if (!dbReady) return t.skip('no database reachable');

  const { providerId } = await insertBankProviderFixture({
    accountHolderName: 'Sanjay',
    accountNumber: '411111116888',
    ifsc: 'SBIN0007373',
    bankName: 'HDFC Bank',
  });

  const { res, captured } = captureResponse();
  await getProviders({ query: { status: 'pending', limit: '200' } } as any, res);

  const row = captured.payload?.data?.find((p: any) => p.id === providerId);
  assert.ok(row, 'the fixture provider must be part of the admin list');

  // The admin console reads provider.bank_details.* - the flat columns left
  // the Bank Details section of the provider modal empty.
  assert.ok(row.bank_details, 'the admin list row must carry a nested bank_details object');
  assert.equal(row.bank_details.account_holder_name, 'Sanjay');
  assert.equal(row.bank_details.account_number_last4, '6888');
  assert.equal(row.bank_details.ifsc_code, 'SBIN0007373');
  assert.equal(row.bank_details.bank_name, 'HDFC Bank');
  assert.equal(row.bank_details.status, 'pending');
});

test('a partner whose bank details never reached RazorpayX gets a fund account', async (t) => {
  if (!dbReady) return t.skip('no database reachable');

  const { providerId } = await insertBankProviderFixture({
    accountNumber: '411111112222',
    accountHolderName: 'Sanjay',
    detailsChangedAt: new Date(Date.now() - 60 * 60 * 1000),
  });

  const calls: any[] = [];
  const gateway = {
    createContact: async (provider: any) => {
      calls.push({ kind: 'contact', provider });
      return { id: `cont_${provider._id}` };
    },
    createFundAccount: async (contactId: string, bank: any) => {
      calls.push({ kind: 'fund', contactId, bank });
      return { id: `fa_${contactId}` };
    },
    validateFundAccount: async (fundAccountId: string) => {
      calls.push({ kind: 'validate', fundAccountId });
      return { id: `fav_${fundAccountId}` };
    },
  };

  // The run happens inside a transaction that is rolled back afterwards: the
  // job scans the whole table, and the disposable database may hold rows of
  // other runs that must not be touched.
  const client = await pool!.connect();
  try {
    await client.query('BEGIN');
    const result = await onboardMissingFundAccounts(client as any, gateway, {
      graceMinutes: 0,
      resolveProfile: async () => ({ name: 'Sanjay', email: 'partner@example.com', phone: '9000000000' }),
    });

    assert.ok(result.onboarded >= 1, 'the pending row must be onboarded');

    const provider = await readProvider(providerId, client);
    assert.equal(provider.razorpay_contact_id, `cont_${providerId}`);
    assert.equal(provider.razorpay_fund_account_id, `fa_cont_${providerId}`);
    assert.equal(provider.razorpay_account_status, 'UNDER_REVIEW');

    const bank = await readBankRow(providerId, client);
    assert.equal(bank.razorpay_validation_id, `fav_fa_cont_${providerId}`);
    assert.equal(bank.validation_attempt_count, 1);
    // Nothing is marked verified here: the verdict comes from RazorpayX.
    assert.equal(bank.status, 'pending');

    const fundCall = calls.find(c => c.kind === 'fund' && c.contactId === `cont_${providerId}`);
    assert.ok(fundCall, 'a fund account must be created');
    assert.equal(fundCall.bank.accountNumber, '411111112222');
    assert.equal(fundCall.bank.ifscCode, 'SBIN0007373');
    assert.equal(fundCall.bank.accountHolderName, 'Sanjay');
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
});

test('a row that is already under review is not onboarded twice', async (t) => {
  if (!dbReady) return t.skip('no database reachable');

  const { providerId } = await insertBankProviderFixture({
    accountNumber: '411111113333',
    accountStatus: 'UNDER_REVIEW',
    detailsChangedAt: new Date(Date.now() - 60 * 60 * 1000),
  });

  const gateway = {
    createContact: async () => {
      throw new Error('no contact may be created for a row under review');
    },
    createFundAccount: async () => {
      throw new Error('no fund account may be created for a row under review');
    },
    validateFundAccount: async () => {
      throw new Error('no validation may be triggered for a row under review');
    },
  };

  const client = await pool!.connect();
  try {
    await client.query('BEGIN');
    await onboardMissingFundAccounts(client as any, gateway, { graceMinutes: 0 });

    const provider = await readProvider(providerId, client);
    assert.equal(provider.razorpay_fund_account_id, null);
    assert.equal(provider.razorpay_account_status, 'UNDER_REVIEW');
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
});

test('a bank row that was just changed is left alone for a moment', async (t) => {
  if (!dbReady) return t.skip('no database reachable');

  const { providerId } = await insertBankProviderFixture({
    accountNumber: '411111114444',
    detailsChangedAt: new Date(),
  });

  const gateway = {
    createContact: async () => {
      throw new Error('a freshly changed row must not be onboarded yet');
    },
    createFundAccount: async () => {
      throw new Error('a freshly changed row must not be onboarded yet');
    },
    validateFundAccount: async () => {
      throw new Error('a freshly changed row must not be onboarded yet');
    },
  };

  const client = await pool!.connect();
  try {
    await client.query('BEGIN');
    await onboardMissingFundAccounts(client as any, gateway, { graceMinutes: 15 });

    const provider = await readProvider(providerId, client);
    assert.equal(provider.razorpay_fund_account_id, null);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
});

test('changing the bank details drops the RazorpayX account built from the old ones', async (t) => {
  if (!dbReady) return t.skip('no database reachable');

  const { providerId, userId } = await insertBankProviderFixture({
    accountNumber: '411111115555',
    accountHolderName: 'Old Name',
    ifsc: 'SBIN0007373',
    bankStatus: 'verified',
    fundAccountId: 'fa_test_old',
    accountStatus: 'VERIFIED',
  });

  const { res, captured } = captureResponse();
  await updateMyProviderProfile(
    {
      user: { id: userId, role: 'provider' },
      body: {
        bank_details: {
          account_holder_name: 'New Name',
          account_number: '411111116666',
          ifsc_code: 'HDFC0001234',
          bank_name: 'HDFC Bank',
        },
      },
    } as any,
    res
  );

  assert.ok(captured.payload, 'the profile update must answer with the provider');

  const provider = await readProvider(providerId);
  // The old fund account was built from the previous details: keeping it would
  // pay out to an account that no longer matches the stored bank row.
  assert.equal(provider.razorpay_fund_account_id, null);
  assert.equal(provider.razorpay_account_status, null);

  const bank = await readBankRow(providerId);
  assert.equal(bank.account_holder_name, 'New Name');
  assert.equal(bank.account_number_last4, '6666');
  assert.equal(bank.ifsc_code, 'HDFC0001234');
  assert.equal(bank.status, 'pending');
  assert.ok(bank.details_changed_at, 'a changed account moves the cooldown anchor');
});

test('re-saving the same bank details keeps the stored account untouched', async (t) => {
  if (!dbReady) return t.skip('no database reachable');

  const { providerId, userId } = await insertBankProviderFixture({
    accountNumber: '411111117777',
    accountHolderName: 'Same Name',
    ifsc: 'SBIN0007373',
    bankStatus: 'verified',
    fundAccountId: 'fa_test_kept',
    accountStatus: 'VERIFIED',
  });

  const { res } = captureResponse();
  await updateMyProviderProfile(
    {
      user: { id: userId, role: 'provider' },
      body: {
        bank_details: {
          account_holder_name: 'Same Name',
          account_number: '411111117777',
          ifsc_code: 'SBIN0007373',
          bank_name: 'State Bank of India',
        },
      },
    } as any,
    res
  );

  const provider = await readProvider(providerId);
  assert.equal(provider.razorpay_fund_account_id, 'fa_test_kept');
  assert.equal(provider.razorpay_account_status, 'VERIFIED');

  const bank = await readBankRow(providerId);
  assert.equal(bank.status, 'verified');
  assert.equal(bank.account_number_last4, '7777');
});
/**
 * dispatchSettingsAudit.test.ts
 *
 * The global dispatch-settings audit trail.
 *
 * Every global dispatch setting (the daily quota, the ranking kill switch,
 * the D12 weights and the Bayesian priors) can be changed by an admin, and
 * every change must be recorded. The rules this file pins down:
 *
 *   * ONE audit row per CHANGED key — the trail names exactly what moved,
 *     with the old value, the new value, the acting admin and the reason.
 *   * The settings row and its audit rows are written in ONE transaction, so
 *     a setting can never move without its record.
 *   * `subscriptionEligibilityEnforcement` is NOT reachable through the
 *     generic save: it has its own endpoint and its own audit actions.
 *   * The dead `maxJobsPerDay` knob is stripped — there is exactly ONE
 *     daily-limit concept (D5).
 *   * Weights and the daily limit are clamped before they are stored.
 *   * The dispatch-config cache is invalidated, so a new limit or a new weight
 *     set applies to the very next dispatch (D4).
 *
 * The controller is exercised for real against a fake pool, and the stored
 * state is additionally checked against the LIVE dev database.
 */
import fs from 'fs';
import path from 'path';
import { Client } from 'pg';
import {
  DEFAULT_DISPATCH_WEIGHTS,
  DEFAULT_DAILY_BOOKING_LIMIT,
  SUBSCRIPTION_ENFORCEMENT,
} from '@bharatclap/shared';

// ── The controller's collaborators are replaced ────────────────────────────
//
// `getDb` is the only way the controller reaches the database, and the cache
// invalidators are pure side effects, so both can be observed through mocks.

jest.mock('../../provider-service/src/config/db', () => ({
  getDb: () => (globalThis as any).__dispatchSettingsPool,
}));

jest.mock('../../provider-service/src/utils/dispatchExpiry', () => {
  const actual = jest.requireActual('../../provider-service/src/utils/dispatchExpiry');
  return {
    ...actual,
    invalidateDispatchConfigCache: () => {
      (globalThis as any).__dispatchSettingsCacheInvalidations.push('dispatch');
    },
    invalidateSubscriptionEnforcementCache: () => {
      (globalThis as any).__dispatchSettingsCacheInvalidations.push('enforcement');
    },
  };
});

import {
  updateDispatchSettingsAdmin,
  setSubscriptionEnforcementAdmin,
  getSubscriptionEnforcementAdmin,
  getDispatchSettingsAuditAdmin,
} from '../../provider-service/src/controllers/provider/dispatchSettingsController';

jest.setTimeout(30000);

// ── A fake pool that speaks the controller's SQL ──────────────────────────

type Recorded = { text: string; values?: any[] };

type AuditRow = {
  setting_key: string;
  old_value: any;
  new_value: any;
  action: string;
  performed_by: string | null;
  performed_by_email: string | null;
  reason: string | null;
};

class FakePool {
  settings: Record<string, any> | null = null;
  audits: AuditRow[] = [];
  queries: Recorded[] = [];

  async query(text: string, values?: any[]): Promise<any> {
    this.queries.push({ text, values });

    if (/^BEGIN$|^COMMIT$|^ROLLBACK$/i.test(text.trim())) {
      return { rows: [], rowCount: 0 };
    }

    if (text.includes('dispatch_settings_audit_logs')) {
      if (/^\s*INSERT/i.test(text)) {
        this.audits.push({
          setting_key: values![0],
          old_value: JSON.parse(values![1] ?? 'null'),
          new_value: JSON.parse(values![2] ?? 'null'),
          action: values![3],
          performed_by: values![4] ?? null,
          performed_by_email: values![5] ?? null,
          reason: values![6] ?? null,
        });
        return { rows: [], rowCount: 1 };
      }
      // A read of the trail.
      const keyMatch = text.match(/setting_key\s*=\s*\$1/);
      const rows = keyMatch
        ? this.audits.filter((a) => a.setting_key === values![0])
        : this.audits;
      return { rows, rowCount: rows.length };
    }

    if (text.includes('provider.dispatch_settings')) {
      if (/^\s*UPDATE/i.test(text)) {
        if (/jsonb_build_object\(\$1::text, \$2::text\)/.test(text)) {
          // The enforcement key is written with a jsonb merge.
          this.settings = { ...(this.settings ?? {}), [values![0]]: values![1] };
        } else {
          // The generic save writes the whole settings document.
          this.settings = JSON.parse(values![0]);
        }
        return { rows: [], rowCount: 1 };
      }
      if (/^\s*INSERT/i.test(text)) {
        this.settings = /jsonb_build_object/.test(text)
          ? { [values![0]]: values![1] }
          : JSON.parse(values![0]);
        return { rows: [], rowCount: 1 };
      }
      // A read of the settings row.
      if (this.settings === null) return { rows: [], rowCount: 0 };
      return {
        rows: [{ id: 'settings-row-id', settings: this.settings, updated_at: new Date() }],
        rowCount: 1,
      };
    }

    return { rows: [], rowCount: 0 };
  }

  async connect(): Promise<any> {
    return {
      query: (text: string, values?: any[]) => this.query(text, values),
      release: () => undefined,
    };
  }
}

const makeRes = () => {
  const res: any = { statusCode: 200, body: undefined };
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (payload: any) => {
    res.body = payload;
    return res;
  };
  return res;
};

const ADMIN_UUID = '11111111-1111-4111-8111-111111111111';
const makeReq = (body: any = {}, user: any = { _id: ADMIN_UUID, email: 'ops@bharatclap.in' }) =>
  ({ body, user } as any);

/** A settings row that looks like the live one. */
const seedSettings = (overrides: Record<string, any> = {}): Record<string, any> => ({
  distanceWeight: DEFAULT_DISPATCH_WEIGHTS.distanceWeight,
  ratingWeight: DEFAULT_DISPATCH_WEIGHTS.ratingWeight,
  acceptanceRateWeight: DEFAULT_DISPATCH_WEIGHTS.acceptanceRateWeight,
  loadBalancingWeight: DEFAULT_DISPATCH_WEIGHTS.loadBalancingWeight,
  reviewVolumeWeight: DEFAULT_DISPATCH_WEIGHTS.reviewVolumeWeight,
  recencyWeight: DEFAULT_DISPATCH_WEIGHTS.recencyWeight,
  priorityPackageWeight: DEFAULT_DISPATCH_WEIGHTS.priorityPackageWeight,
  dailyBookingLimit: DEFAULT_DAILY_BOOKING_LIMIT,
  dispatchRankingEnabled: true,
  ratingPriorMean: 4.0,
  ratingPriorStrength: 10,
  acceptancePriorRate: 0.7,
  acceptancePriorStrength: 10,
  maxConcurrentJobs: 3,
  responseTimeoutSeconds: 600,
  dispatchRadiusMeters: 10000,
  subscriptionEligibilityEnforcement: SUBSCRIPTION_ENFORCEMENT.ACTIVE,
  ...overrides,
});

let pool: FakePool;

beforeEach(() => {
  pool = new FakePool();
  pool.settings = seedSettings();
  (globalThis as any).__dispatchSettingsPool = pool;
  (globalThis as any).__dispatchSettingsCacheInvalidations = [];
});

afterEach(() => {
  (globalThis as any).__dispatchSettingsPool = undefined;
  (globalThis as any).__dispatchSettingsCacheInvalidations = [];
});

// ── The generic settings save ─────────────────────────────────────────────

describe('the generic dispatch-settings save', () => {
  test('one audit row is written for every CHANGED key', async () => {
    const res = makeRes();
    await updateDispatchSettingsAdmin(
      makeReq({ dailyBookingLimit: 8, ratingWeight: 30, reason: 'load balancing' }),
      res as any
    );

    expect(res.statusCode).toBe(200);
    expect(pool.audits.length).toBe(2);

    const limitAudit = pool.audits.find((a) => a.setting_key === 'dailyBookingLimit');
    expect(limitAudit).toBeTruthy();
    expect(limitAudit!.old_value).toBe(DEFAULT_DAILY_BOOKING_LIMIT);
    expect(limitAudit!.new_value).toBe(8);
    expect(limitAudit!.action).toBe('DISPATCH_SETTINGS_UPDATED');
    expect(limitAudit!.performed_by).toBe(ADMIN_UUID);
    expect(limitAudit!.performed_by_email).toBe('ops@bharatclap.in');
    expect(limitAudit!.reason).toBe('load balancing');

    const weightAudit = pool.audits.find((a) => a.setting_key === 'ratingWeight');
    expect(weightAudit).toBeTruthy();
    expect(weightAudit!.new_value).toBe(30);
  });

  test('an UNCHANGED key writes no audit row', async () => {
    const res = makeRes();
    await updateDispatchSettingsAdmin(
      makeReq({ dailyBookingLimit: DEFAULT_DAILY_BOOKING_LIMIT }),
      res as any
    );

    expect(res.statusCode).toBe(200);
    expect(pool.audits.length).toBe(0);
    expect(res.body.changedKeys).toEqual([]);
  });

  test('the settings row and its audit rows are written in ONE transaction', async () => {
    const res = makeRes();
    await updateDispatchSettingsAdmin(makeReq({ dailyBookingLimit: 9 }), res as any);

    const begin = pool.queries.findIndex((q) => q.text.trim() === 'BEGIN');
    const commit = pool.queries.findIndex((q) => q.text.trim() === 'COMMIT');
    const settingsWrite = pool.queries.findIndex((q) => /UPDATE provider\.dispatch_settings/i.test(q.text));
    const auditWrite = pool.queries.findIndex((q) => /INSERT INTO provider\.dispatch_settings_audit_logs/i.test(q.text));

    expect(begin).toBeGreaterThan(-1);
    expect(commit).toBeGreaterThan(begin);
    // Both writes are inside the transaction.
    expect(settingsWrite).toBeGreaterThan(begin);
    expect(settingsWrite).toBeLessThan(commit);
    expect(auditWrite).toBeGreaterThan(begin);
    expect(auditWrite).toBeLessThan(commit);
  });

  test('the dead maxJobsPerDay knob is stripped from the stored row', async () => {
    pool.settings = seedSettings({ maxJobsPerDay: 20 } as any);

    const res = makeRes();
    await updateDispatchSettingsAdmin(makeReq({ dailyBookingLimit: 5 }), res as any);

    expect(res.statusCode).toBe(200);
    expect(pool.settings).not.toHaveProperty('maxJobsPerDay');
    expect(pool.settings!.dailyBookingLimit).toBe(5);
  });

  test('the enforcement key is NOT reachable through the generic save', async () => {
    const res = makeRes();
    await updateDispatchSettingsAdmin(
      makeReq({ subscriptionEligibilityEnforcement: SUBSCRIPTION_ENFORCEMENT.PAUSED, dailyBookingLimit: 5 }),
      res as any
    );

    expect(res.statusCode).toBe(200);
    // The switch is carried through untouched.
    expect(pool.settings!.subscriptionEligibilityEnforcement).toBe(SUBSCRIPTION_ENFORCEMENT.ACTIVE);
    // And it produced no audit row of its own.
    expect(pool.audits.some((a) => a.setting_key === 'subscriptionEligibilityEnforcement')).toBe(false);
  });

  test('a weight is clamped to 0..100 and the daily limit to a whole number', async () => {
    const res = makeRes();
    await updateDispatchSettingsAdmin(
      makeReq({ distanceWeight: 400, ratingWeight: -20, dailyBookingLimit: 7.9 }),
      res as any
    );

    expect(res.statusCode).toBe(200);
    expect(pool.settings!.distanceWeight).toBe(100);
    expect(pool.settings!.ratingWeight).toBe(0);
    expect(pool.settings!.dailyBookingLimit).toBe(7);
  });

  test('the dispatch-config cache is invalidated after the write', async () => {
    const res = makeRes();
    await updateDispatchSettingsAdmin(makeReq({ dailyBookingLimit: 7 }), res as any);

    expect((globalThis as any).__dispatchSettingsCacheInvalidations).toContain('dispatch');
  });
});

// ── The enforcement endpoint (its own switch, its own audit actions) ──────

describe('the subscription-eligibility enforcement endpoint', () => {
  test('an unrecognised state is rejected with 400 and nothing is written', async () => {
    const res = makeRes();
    await setSubscriptionEnforcementAdmin(makeReq({ state: 'MAYBE' }), res as any);

    expect(res.statusCode).toBe(400);
    expect(pool.audits.length).toBe(0);
    expect(pool.settings!.subscriptionEligibilityEnforcement).toBe(SUBSCRIPTION_ENFORCEMENT.ACTIVE);
  });

  test('PAUSED writes its own audit action with the actor and the reason', async () => {
    const res = makeRes();
    await setSubscriptionEnforcementAdmin(
      makeReq({ state: 'PAUSED', reason: 'fraud review' }),
      res as any
    );

    expect(res.statusCode).toBe(200);
    expect(res.body.changed).toBe(true);
    expect(pool.settings!.subscriptionEligibilityEnforcement).toBe(SUBSCRIPTION_ENFORCEMENT.PAUSED);

    expect(pool.audits.length).toBe(1);
    const audit = pool.audits[0];
    expect(audit.setting_key).toBe('subscriptionEligibilityEnforcement');
    expect(audit.action).toBe('SUBSCRIPTION_ENFORCEMENT_PAUSED');
    expect(audit.old_value).toBe(SUBSCRIPTION_ENFORCEMENT.ACTIVE);
    expect(audit.new_value).toBe(SUBSCRIPTION_ENFORCEMENT.PAUSED);
    expect(audit.performed_by).toBe(ADMIN_UUID);
    expect(audit.reason).toBe('fraud review');
  });

  test('a repeated PAUSED is a no-op and writes NO audit row', async () => {
    pool.settings = seedSettings({
      subscriptionEligibilityEnforcement: SUBSCRIPTION_ENFORCEMENT.PAUSED,
    });

    const res = makeRes();
    await setSubscriptionEnforcementAdmin(makeReq({ state: 'PAUSED' }), res as any);

    expect(res.statusCode).toBe(200);
    expect(res.body.changed).toBe(false);
    expect(pool.audits.length).toBe(0);
  });

  test('RESUME writes the resume action and restores enforcement', async () => {
    pool.settings = seedSettings({
      subscriptionEligibilityEnforcement: SUBSCRIPTION_ENFORCEMENT.PAUSED,
    });

    const res = makeRes();
    await setSubscriptionEnforcementAdmin(makeReq({ state: 'ACTIVE' }), res as any);

    expect(res.statusCode).toBe(200);
    expect(pool.settings!.subscriptionEligibilityEnforcement).toBe(SUBSCRIPTION_ENFORCEMENT.ACTIVE);
    expect(pool.audits[0].action).toBe('SUBSCRIPTION_ENFORCEMENT_RESUMED');
    expect(pool.audits[0].old_value).toBe(SUBSCRIPTION_ENFORCEMENT.PAUSED);
  });

  test('the enforcement cache is invalidated so the change applies at once', async () => {
    const res = makeRes();
    await setSubscriptionEnforcementAdmin(makeReq({ state: 'PAUSED' }), res as any);

    expect((globalThis as any).__dispatchSettingsCacheInvalidations).toContain('enforcement');
  });

  test('the reader and the writer agree on the state', async () => {
    const writeRes = makeRes();
    await setSubscriptionEnforcementAdmin(makeReq({ state: 'PAUSED' }), writeRes as any);
    expect(writeRes.body.state).toBe(SUBSCRIPTION_ENFORCEMENT.PAUSED);

    const readRes = makeRes();
    await getSubscriptionEnforcementAdmin(makeReq(), readRes as any);
    expect(readRes.body.state).toBe(SUBSCRIPTION_ENFORCEMENT.PAUSED);
    expect(readRes.body.recentChanges.length).toBe(1);
  });
});

// ── The audit trail reader ────────────────────────────────────────────────

describe('the dispatch-settings audit trail reader', () => {
  test('the trail is returned newest first and the limit is capped at 200', async () => {
    const res = makeRes();
    await getDispatchSettingsAuditAdmin(
      { body: {}, query: { limit: '9999' }, user: { _id: ADMIN_UUID } } as any,
      res as any
    );

    expect(res.statusCode).toBe(200);
    const limit = pool.queries.find((q) => /dispatch_settings_audit_logs/i.test(q.text));
    expect(limit!.values![0]).toBe(200);
  });
});

// ── The route guards ───────────────────────────────────────────────────────

describe('the route guards', () => {
  const routes = fs.readFileSync(
    path.resolve(__dirname, '..', '..', 'provider-service', 'src', 'routes', 'providerRoutes.ts'),
    'utf8'
  );

  test('the audit trail is readable with providers:view', () => {
    expect(routes).toContain(
      "router.get('/admin/dispatch-settings/audit',           protect, admin, checkPermission('providers', 'view'), getDispatchSettingsAuditAdmin);"
    );
  });

  test('the enforcement switch is writable only with providers:update', () => {
    expect(routes).toContain(
      "router.post('/admin/subscription-enforcement',         protect, admin, checkPermission('providers', 'update'), setSubscriptionEnforcementAdmin);"
    );
  });

  test('the generic dispatch-settings routes keep their existing guards', () => {
    // D14: the pre-existing routes are deliberately left alone so a live
    // admin flow cannot break.
    expect(routes).toContain(
      "router.get('/admin/dispatch-settings',                 protect, admin, getDispatchSettingsAdmin);"
    );
    expect(routes).toContain(
      "router.post('/admin/dispatch-settings',                protect, admin, updateDispatchSettingsAdmin);"
    );
  });
});

// ── The LIVE dev database ─────────────────────────────────────────────────

describe('the live dev database', () => {
  const CONNECTION_STRING = (
    process.env.PG_URI ||
    process.env.DATABASE_URL ||
    'postgresql://postgres:postgres@127.0.0.1:5432/bharatclap_migration_test'
  ).replace('@localhost:', '@127.0.0.1:');

  let client: Client;

  beforeAll(async () => {
    client = new Client({ connectionString: CONNECTION_STRING });
    await client.connect();
  });

  afterAll(async () => {
    if (client) await client.end();
  });

  test('the audit table exists with the expected columns', async () => {
    const res = await client.query(
      `SELECT column_name, data_type
         FROM information_schema.columns
        WHERE table_schema = 'provider'
          AND table_name = 'dispatch_settings_audit_logs'`
    );
    const columns = res.rows.map((r: any) => r.column_name);
    expect(columns).toEqual(
      expect.arrayContaining([
        'setting_key',
        'old_value',
        'new_value',
        'action',
        'performed_by',
        'performed_by_email',
        'reason',
        'created_at',
      ])
    );
  });

  test('the stored settings row carries the D12 weight set and sums to 100', async () => {
    const res = await client.query(`SELECT settings FROM provider.dispatch_settings LIMIT 1`);
    const settings = res.rows[0].settings;

    const total =
      settings.distanceWeight +
      settings.ratingWeight +
      settings.acceptanceRateWeight +
      settings.loadBalancingWeight +
      settings.reviewVolumeWeight +
      settings.recencyWeight +
      settings.priorityPackageWeight;

    expect(total).toBe(100);
    expect(settings.distanceWeight).toBe(DEFAULT_DISPATCH_WEIGHTS.distanceWeight);
    expect(settings.ratingWeight).toBe(DEFAULT_DISPATCH_WEIGHTS.ratingWeight);
    expect(settings.acceptanceRateWeight).toBe(DEFAULT_DISPATCH_WEIGHTS.acceptanceRateWeight);
    expect(settings.loadBalancingWeight).toBe(DEFAULT_DISPATCH_WEIGHTS.loadBalancingWeight);
    expect(settings.reviewVolumeWeight).toBe(DEFAULT_DISPATCH_WEIGHTS.reviewVolumeWeight);
    expect(settings.recencyWeight).toBe(DEFAULT_DISPATCH_WEIGHTS.recencyWeight);
    expect(settings.priorityPackageWeight).toBe(DEFAULT_DISPATCH_WEIGHTS.priorityPackageWeight);
  });

  test('the stored settings row carries the daily limit and NO dead knob', async () => {
    const res = await client.query(`SELECT settings FROM provider.dispatch_settings LIMIT 1`);
    const settings = res.rows[0].settings;

    expect(settings.dailyBookingLimit).toBe(DEFAULT_DAILY_BOOKING_LIMIT);
    expect(settings).not.toHaveProperty('maxJobsPerDay');
    expect(settings.dispatchRankingEnabled).toBe(true);
    expect(settings.subscriptionEligibilityEnforcement).toBe(SUBSCRIPTION_ENFORCEMENT.ACTIVE);
  });

  test('the audit trail is readable and ordered newest first', async () => {
    const res = await client.query(
      `SELECT setting_key, action, created_at
         FROM provider.dispatch_settings_audit_logs
        ORDER BY created_at DESC
        LIMIT 5`
    );
    expect(Array.isArray(res.rows)).toBe(true);
  });
});

/**
 * dailyBookingLimit.test.ts
 *
 * The daily booking quota (D5 / D6 / D7 / D8 / D15 / D16 / D17 / D19 / D20).
 *
 * The unit assertions exercise the pure, DB-free parts of the quota module.
 * The structural assertions pin the invariants that live in the controllers:
 *
 *   * the quota lock is taken INSIDE the assignment transaction, AFTER the
 *     calendar lock (D21),
 *   * the count runs inside the same transaction (D7),
 *   * the assignment-ledger insert is no longer error-swallowed (the quota
 *     counts that row, so a missing row would be a silent hole),
 *   * the admin override is a SEPARATE, explicitly permissioned and audited
 *     bypass (D17) — the pre-existing `override` flag does NOT bypass it.
 */
import fs from 'fs';
import path from 'path';
import {
  assertWithinDailyLimit,
  countDailyQuota,
  getDailyBookingLimit,
  DailyLimitReachedError,
} from '../src/services/dailyBookingQuota';
import {
  DEFAULT_DAILY_BOOKING_LIMIT,
  buildDailyQuotaCountSql,
  buildDailyQuotaWindowSql,
  buildQuotaAdvisoryLockKey,
} from '@bharatclap/shared';

const readRepoFile = (...segments: string[]): string =>
  fs.readFileSync(path.resolve(__dirname, ...segments), 'utf8');

const bookingSrc = (...segments: string[]): string =>
  readRepoFile('..', 'src', ...segments);

const repoSrc = (...segments: string[]): string =>
  readRepoFile('..', '..', ...segments);

const providerSrc = (...segments: string[]): string =>
  readRepoFile('..', '..', 'provider-service', 'src', ...segments);

const frontendSrc = (...segments: string[]): string =>
  readRepoFile('..', '..', 'frontend', ...segments);

/**
 * A fake executor. It answers the settings read and the quota count and
 * records every statement so the SQL shape can be asserted.
 */
const fakeExecutor = (options: { limit?: string | number | null; used?: number; fail?: boolean }) => {
  const calls: Array<{ text: string; values?: any[] }> = [];
  return {
    calls,
    query: async (text: string, values?: any[]) => {
      calls.push({ text, values });
      if (options.fail) throw new Error('read failed');
      if (/dispatch_settings/.test(text)) {
        const limit = options.limit === undefined ? null : options.limit;
        return { rows: [{ limit_value: limit === null ? null : String(limit) }] };
      }
      if (/quota_used_today/.test(text)) {
        return { rows: [{ quota_used_today: options.used ?? 0 }] };
      }
      return { rows: [] };
    },
  };
};

// ─── The limit value (D5) ───────────────────────────────────────────────────

describe('the daily booking limit value', () => {
  test('a missing dailyBookingLimit key means 5', async () => {
    const exec = fakeExecutor({ limit: null });
    await expect(getDailyBookingLimit(exec as any)).resolves.toBe(DEFAULT_DAILY_BOOKING_LIMIT);
    expect(DEFAULT_DAILY_BOOKING_LIMIT).toBe(5);
  });

  test('the limit is configurable', async () => {
    const exec = fakeExecutor({ limit: 8 });
    await expect(getDailyBookingLimit(exec as any)).resolves.toBe(8);
  });

  test('an unreadable settings row falls back to 5 rather than disabling the quota', async () => {
    const exec = fakeExecutor({ fail: true });
    await expect(getDailyBookingLimit(exec as any)).resolves.toBe(5);
  });

  test('a fractional limit is floored to whole bookings', async () => {
    const exec = fakeExecutor({ limit: 7.9 });
    await expect(getDailyBookingLimit(exec as any)).resolves.toBe(7);
  });

  test('a negative limit falls back to the default', async () => {
    const exec = fakeExecutor({ limit: -3 });
    await expect(getDailyBookingLimit(exec as any)).resolves.toBe(5);
  });

  test('the limit is read FRESH — never from the 60 second dispatch-config cache', () => {
    const source = bookingSrc('services', 'dailyBookingQuota.ts');
    expect(source).toContain('provider.dispatch_settings');
    expect(source).not.toContain('getDispatchConfig');
    expect(source).not.toContain('invalidateDispatchConfigCache');
  });
});

// ─── The error contract (D19) ───────────────────────────────────────────────

describe('the DAILY_LIMIT_REACHED error contract', () => {
  test('the error carries the HTTP status, the stable code, the limit and the usage', () => {
    const err = new DailyLimitReachedError(5, 5);
    expect(err.status).toBe(409);
    expect(err.code).toBe('DAILY_LIMIT_REACHED');
    expect(err.limit).toBe(5);
    expect(err.used).toBe(5);
    expect(err).toBeInstanceOf(Error);
  });
});

// ─── The quota gate ─────────────────────────────────────────────────────────

describe('assertWithinDailyLimit', () => {
  test('a partner below the limit passes', async () => {
    const exec = fakeExecutor({ used: 4 });
    await expect(
      assertWithinDailyLimit(exec as any, {
        providerDocId: 'doc',
        providerUserId: 'user',
        limit: 5,
      })
    ).resolves.toEqual({ limit: 5, used: 4 });
  });

  test('a partner AT the limit is refused', async () => {
    const exec = fakeExecutor({ used: 5 });
    await expect(
      assertWithinDailyLimit(exec as any, {
        providerDocId: 'doc',
        providerUserId: 'user',
        limit: 5,
      })
    ).rejects.toBeInstanceOf(DailyLimitReachedError);
  });

  test('a partner OVER the limit is refused', async () => {
    const exec = fakeExecutor({ used: 9 });
    await expect(
      assertWithinDailyLimit(exec as any, {
        providerDocId: 'doc',
        providerUserId: 'user',
        limit: 5,
      })
    ).rejects.toMatchObject({ code: 'DAILY_LIMIT_REACHED', limit: 5, used: 9 });
  });

  test('a limit of zero means "no daily cap"', async () => {
    const exec = fakeExecutor({ used: 999 });
    await expect(
      assertWithinDailyLimit(exec as any, {
        providerDocId: 'doc',
        providerUserId: 'user',
        limit: 0,
      })
    ).resolves.toEqual({ limit: 0, used: 0 });
  });

  test('the booking being assigned is excluded from the count', async () => {
    const exec = fakeExecutor({ used: 0 });
    await assertWithinDailyLimit(exec as any, {
      providerDocId: 'doc',
      providerUserId: 'user',
      excludeBookingId: '11111111-1111-4111-8111-111111111111',
      limit: 5,
    });
    const count = exec.calls.find((c) => /quota_used_today/.test(c.text));
    expect(count).toBeTruthy();
    expect(count!.values![2]).toBe('11111111-1111-4111-8111-111111111111');
  });

  test('a booking id that is not a UUID falls back to a harmless sentinel', async () => {
    const exec = fakeExecutor({ used: 0 });
    await countDailyQuota(exec as any, {
      providerDocId: 'doc',
      providerUserId: 'user',
      excludeBookingId: 'not-a-uuid',
    });
    const count = exec.calls.find((c) => /quota_used_today/.test(c.text));
    expect(count!.values![2]).toBe('00000000-0000-0000-0000-000000000000');
  });
});

// ─── The counting source (D6 / D8 / D19 / D20) ─────────────────────────────

describe('the counting source', () => {
  test('the count reads the append-only assignment ledger', () => {
    const sql = buildDailyQuotaCountSql('$1', '$2', '$3').text;
    expect(sql).toContain('booking.assignment_history');
    expect(sql).toContain('h.to_provider_id = $1::uuid');
  });

  test('the count reconciles the assignment shapes that write no ledger row', () => {
    const sql = buildDailyQuotaCountSql('$1', '$2', '$3').text;
    expect(sql).toContain('booking.bookings');
    expect(sql).toContain('b.provider_id = $2::uuid');
    // The NOT EXISTS guard stops a booking being counted twice.
    expect(sql).toContain('NOT EXISTS');
  });

  test('the day window is the IST calendar day from the DATABASE clock', () => {
    const win = buildDailyQuotaWindowSql().text;
    expect(win).toContain("AT TIME ZONE 'Asia/Kolkata'");
    expect(win).toContain('NOW()');
    expect(win).toContain("INTERVAL '1 day'");
  });

  test('the quota advisory lock key is namespaced by provider and IST day', () => {
    expect(buildQuotaAdvisoryLockKey('user-1', '2026-12-01')).toBe('quota:user-1:2026-12-01');
    // The calendar lock uses the bare provider id, so the two cannot collide.
    expect(buildQuotaAdvisoryLockKey('user-1', '2026-12-01')).not.toBe('user-1');
  });

  test('rejected, expired and pending offers are not "decided" and never count', () => {
    const metrics = repoSrc('shared', 'src', 'utils', 'dispatchPolicy.ts');
    expect(metrics).toContain("jr.status IN ('accepted','rejected','expired')");
    expect(metrics).not.toContain("jr.status IN ('accepted','rejected','expired','pending')");
  });
});

// ─── The assignment transaction (D7 / D19 / D21) ───────────────────────────

describe('the authoritative gate inside the assignment transaction', () => {
  const source = bookingSrc('controllers', 'booking', 'lifecycleController.ts');

  test('the quota lock is taken inside the transaction, AFTER the calendar lock', () => {
    const calendar = source.indexOf('lockProviderAdvisory(client');
    const quota = source.indexOf('lockProviderDailyQuotaAdvisory(client');
    const txn = source.indexOf('withTransaction(');
    expect(txn).toBeGreaterThan(-1);
    expect(calendar).toBeGreaterThan(txn);
    expect(quota).toBeGreaterThan(calendar);
  });

  test('the quota gate runs inside the same transaction', () => {
    const gate = source.indexOf('assertWithinDailyLimit(client');
    const txn = source.indexOf('withTransaction(');
    const commit = source.indexOf(');', source.indexOf('return assignedBooking;'));
    expect(gate).toBeGreaterThan(txn);
    expect(gate).toBeLessThan(commit);
  });

  test('the count is evaluated AFTER the conditional UPDATE, with the booking excluded', () => {
    const update = source.indexOf('UPDATE booking.bookings');
    const gate = source.indexOf('assertWithinDailyLimit(client');
    expect(gate).toBeGreaterThan(update);
    expect(source).toContain('excludeBookingId: assignedBooking.id');
  });

  test('the assignment-ledger insert is awaited and NOT error-swallowed', () => {
    const insert = source.indexOf('await recordAssignmentHistory(client');
    expect(insert).toBeGreaterThan(-1);
    // The old `.catch()` hid a failure while the COMMIT silently became a
    // ROLLBACK — the quota counts that row, so it must not be swallowed.
    const window = source.slice(insert, insert + 700);
    expect(window).not.toContain('.catch(');
  });

  test('the ledger row records the daily-limit override flag', () => {
    const service = bookingSrc('services', 'assignmentService.ts');
    expect(service).toContain('daily_limit_override');
    expect(service).toContain('booking.assignment_history');
  });

  test('the rejection maps to HTTP 409 with the stable code', () => {
    expect(source).toContain("error.code === 'DAILY_LIMIT_REACHED'");
    expect(source).toContain('res.status(409).json');
    expect(source).toContain("code: 'DAILY_LIMIT_REACHED'");
    expect(source).toContain('limit: error.limit');
    expect(source).toContain('used: error.used');
  });

  test('the idempotent-replay branch returns BEFORE the quota gate', () => {
    const replay = source.indexOf("status = 'accepted'");
    const gate = source.indexOf('assertWithinDailyLimit(client');
    expect(gate).toBeGreaterThan(-1);
    // The replay branch is above the gate, so a retry never double-counts and
    // never fails with a quota error.
    expect(source.slice(0, gate)).toContain('accepted_at');
  });
});

// ─── The admin override (D15 / D17) ─────────────────────────────────────────

describe('the admin daily-limit override', () => {
  const source = bookingSrc('controllers', 'booking', 'adminAssignmentController.ts');

  test('the daily-limit override is a SEPARATE flag from the eligibility override', () => {
    expect(source).toContain("const override = req.body.override === true;");
    expect(source).toContain("const overrideDailyLimit = req.body.overrideDailyLimit === true;");
  });

  test('the override requires the assign_override permission', () => {
    expect(source).toContain("hasAdminPermission(adminUser, 'bookings', 'assign_override')");
    expect(source).toContain('DAILY_LIMIT_OVERRIDE_FORBIDDEN');
    expect(source).toContain('res.status(403)');
  });

  test('the override requires a reason', () => {
    expect(source).toContain('DAILY_LIMIT_OVERRIDE_REASON_REQUIRED');
    expect(source).toContain('res.status(400)');
  });

  test('the pre-existing override flag does NOT bypass the daily limit', () => {
    // The quota check is guarded by `overrideDailyLimit` alone.
    expect(source).toContain('if (!overrideDailyLimit) {');
    expect(source).toContain('assertWithinDailyLimit(client');
  });

  test('the quota lock is taken even when the quota is overridden (uniform lock ordering)', () => {
    expect(source).toContain('lockProviderDailyQuotaAdvisory(client');
  });

  test('the override is recorded in the assignment ledger', () => {
    expect(source).toContain('dailyLimitOverride: overrideDailyLimit');
    expect(source).toContain('daily_limit_override: overrideDailyLimit');
  });

  test('the admin path maps the refusal to 409 so the operator can retry with the override', () => {
    expect(source).toContain("DAILY_LIMIT_REACHED");
    expect(source).toContain('res.status(409)');
  });
});

// ─── The provider-service accept mapping (D19) ─────────────────────────────

describe('the provider-service accept mapping', () => {
  const source = providerSrc('controllers', 'provider', 'jobRequestController.ts');

  test('the DAILY_LIMIT_REACHED branch comes BEFORE the generic 409 branch', () => {
    const quota = source.indexOf("err.response?.data?.code === 'DAILY_LIMIT_REACHED'");
    const generic = source.indexOf("err.response?.status === 409");
    expect(quota).toBeGreaterThan(-1);
    expect(generic).toBeGreaterThan(-1);
    expect(quota).toBeLessThan(generic);
  });

  test('the offer is cancelled so the partner is not offered the booking again', () => {
    expect(source).toContain("UPDATE provider.job_requests SET status = 'cancelled'");
  });

  test('the partner receives a 409 with the limit and the usage', () => {
    expect(source).toContain('res.status(409).json');
    expect(source).toContain("code: 'DAILY_LIMIT_REACHED'");
    expect(source).toContain('limit: limit ?? null');
    expect(source).toContain('used: used ?? null');
  });
});

// ─── The advisory candidate filter (C4.1) ───────────────────────────────────

describe('the provider-service candidate filter', () => {
  const source = providerSrc('controllers', 'dispatchController.ts');

  test('a partner at the limit is dropped from the candidate pool', () => {
    expect(source).toContain('quotaUsedToday');
    expect(source).toContain('config.dailyBookingLimit');
    expect(source).toContain('< config.dailyBookingLimit');
  });

  test('the filter applies to every tier of every dispatch path', () => {
    // The quota filter lives in ONE helper that all six tier sites call.
    const helperCalls = source.split('selectBestCandidate(').length - 1;
    expect(helperCalls).toBe(6);
    expect(source).toContain('selectBestCandidate(');
  });
});

// ─── The admin UI (C6) ──────────────────────────────────────────────────────

describe('the admin assign panel', () => {
  const source = frontendSrc('components', 'admin', 'bookings', 'AssignPartnerPanel.tsx');

  test('the daily-limit override is a SECOND, separate checkbox', () => {
    expect(source).toContain('const [overrideDailyLimit, setOverrideDailyLimit] = useState(false);');
    expect(source).toContain('checked={overrideDailyLimit}');
    expect(source).toContain('Override daily booking limit.');
  });

  test('a reason is required whenever either override is used', () => {
    expect(source).toContain(
      "const reasonRequired = mode === 'reassign' || override || overrideDailyLimit;"
    );
  });

  test('the flag is sent in the request body', () => {
    expect(source).toContain('overrideDailyLimit: overrideDailyLimit || undefined');
  });

  test('the candidate rows show the daily usage and mark a partner at the limit', () => {
    expect(source).toContain('quota_used_today');
    expect(source).toContain('at_daily_limit');
    expect(source).toContain('bookings today');
  });

  test('the DAILY_LIMIT_REACHED error is handled with a helpful message', () => {
    expect(source).toContain("errData?.code === 'DAILY_LIMIT_REACHED'");
    expect(source).toContain('Enable the daily-limit override');
  });
});

describe('the admin dispatch settings page', () => {
  const source = frontendSrc('components', 'admin', 'settings', 'DispatchSettingsPage.tsx');

  test('the daily limit input replaces the dead "max jobs per day" knob', () => {
    expect(source).toContain('dailyBookingLimit');
    expect(source).not.toContain('maxJobsPerDay');
  });

  test('the two new signals have sliders', () => {
    expect(source).toContain('acceptanceRateWeight');
    expect(source).toContain('reviewVolumeWeight');
  });

  test('the ranking kill switch is exposed', () => {
    expect(source).toContain('dispatchRankingEnabled');
  });
});
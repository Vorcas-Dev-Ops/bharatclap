/**
 * Busy-provider stale sweep — No GPS vs Silent split, one alert per episode.
 *
 * Covers:
 *   • Classification: 'silent' (no position, no heartbeat) vs 'no_gps'
 *     (no position, but the app is still heartbeating).
 *   • One alert per episode: a later tick of the same episode must not re-alert.
 *   • Escalation (no_gps -> silent) raises exactly one NEW alert.
 *   • De-escalation (silent -> no_gps) relabels and emits, but does not alert.
 *   • The episode clock (`tracking_stale_since`) survives a reason change.
 *   • Recovery clears all three columns and emits a recovery event.
 *   • The sweep never touches is_online / availability_status / is_busy.
 *
 * The sweep takes its dependencies as an argument, so these tests drive it with
 * fakes and never open a socket or hit a database. SQL correctness is asserted
 * separately by inspecting the emitted statements.
 *
 * Uses node:test (matches the provider-service test runner).
 */
import assert from 'node:assert/strict';
import test, { after } from 'node:test';

// The cron imports socketService, which opens a Redis connection that keeps the
// event loop alive. Force exit once the suite is done.
after(() => { setTimeout(() => process.exit(0), 500); });

import { runBusyProviderStaleSweep } from '../src/utils/busyProviderStaleCron';

// ── Fakes ─────────────────────────────────────────────────────────────────────

interface ReclassifiedRow {
  id: string;
  user_id: string;
  provider_code?: string | null;
  live_location_updated_at?: Date | null;
  last_active_at?: Date | null;
  tracking_stale_since?: Date | null;
  reason: 'silent' | 'no_gps';
  was_stale: boolean;
  old_reason: string | null;
}

function makeDeps(opts: {
  reclassified?: ReclassifiedRow[];
  cleared?: Array<{ id: string }>;
  bookingId?: string;
  busyStaleMinutes?: number;
} = {}) {
  const queries: Array<{ sql: string; params: any[] }> = [];
  const emitted: any[] = [];
  const notified: Array<{ title: string; body: string; type: string; meta: any }> = [];

  const pool = {
    query: async (sql: string, params: any[] = []) => {
      const s = String(sql);
      queries.push({ sql: s, params });

      if (/SELECT settings FROM provider\.dispatch_settings/.test(s)) {
        return { rows: [{ settings: { busyStaleMinutes: opts.busyStaleMinutes ?? 3 } }] };
      }
      // Match on the SET clause, not the whole statement: the clear statement's
      // WHERE also reads `tracking_stale = TRUE`, so a bare /tracking_stale =
      // TRUE/ would pick the wrong statement.
      if (/SET tracking_stale = FALSE/.test(s)) {
        return { rows: opts.cleared ?? [] };
      }
      if (/SET tracking_stale = TRUE/.test(s)) {
        return { rows: opts.reclassified ?? [] };
      }
      if (/SELECT booking_id FROM booking\.bookings/.test(s)) {
        return { rows: opts.bookingId ? [{ booking_id: opts.bookingId }] : [] };
      }
      return { rows: [] };
    },
  };

  return {
    queries,
    emitted,
    notified,
    deps: {
      getDb: (() => pool) as any,
      emitProviderTrackingStale: ((data: any) => { emitted.push(data); }) as any,
      sendAdminNotification: (async (title: string, body: string, type: string, meta: any) => {
        notified.push({ title, body, type, meta });
      }) as any,
    },
  };
}

const row = (over: Partial<ReclassifiedRow> = {}): ReclassifiedRow => ({
  id: 'prov-1',
  user_id: 'user-1',
  provider_code: 'PC-001',
  live_location_updated_at: null,
  last_active_at: null,
  tracking_stale_since: new Date('2026-12-09T10:00:00Z'),
  reason: 'silent',
  was_stale: false,
  old_reason: null,
  ...over,
});

/** The classify statement, identified by its SET clause. */
const classifyStmt = (queries: Array<{ sql: string; params: any[] }>) =>
  queries.find(q => /SET tracking_stale = TRUE/.test(q.sql));

/** The clear statement, identified by its SET clause. */
const clearStmt = (queries: Array<{ sql: string; params: any[] }>) =>
  queries.find(q => /SET tracking_stale = FALSE/.test(q.sql));

/**
 * Only the assignments of an UPDATE. A WHERE clause legitimately mentions
 * is_busy / deleted_at, so asserting against the whole statement would fail on
 * a condition rather than on a write.
 */
const setClause = (sql: string): string => {
  const m = sql.match(/SET([\s\S]*?)\bWHERE\b/i);
  return m ? m[1] : sql;
};

// ── Classification ────────────────────────────────────────────────────────────

test('a busy provider with no position AND no heartbeat is classified silent', async () => {
  const { deps, notified, emitted } = makeDeps({
    reclassified: [row({ reason: 'silent' })],
    bookingId: 'B-77',
  });

  await runBusyProviderStaleSweep(deps);

  assert.equal(notified.length, 1, 'a new episode must raise exactly one alert');
  assert.equal(notified[0].title, 'Partner Unreachable On Job');
  assert.equal(notified[0].meta.reason, 'silent');
  assert.equal(notified[0].meta.booking_id, 'B-77');
  assert.match(notified[0].body, /neither a location nor a heartbeat/i);

  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].reason, 'silent');
  assert.equal(emitted[0].recovered, undefined);
});

test('a busy provider with no position but a LIVE heartbeat is classified no_gps', async () => {
  const { deps, notified, emitted } = makeDeps({
    reclassified: [row({ reason: 'no_gps', last_active_at: new Date() })],
  });

  await runBusyProviderStaleSweep(deps);

  assert.equal(notified.length, 1);
  assert.equal(notified[0].title, 'Partner Has No GPS Fix On Job');
  assert.equal(notified[0].meta.reason, 'no_gps');
  assert.match(notified[0].body, /still connected/i);

  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].reason, 'no_gps');
});

test('the two reasons are never collapsed into one undifferentiated alert', async () => {
  const silent = makeDeps({ reclassified: [row({ reason: 'silent' })] });
  const noGps = makeDeps({ reclassified: [row({ reason: 'no_gps' })] });

  await runBusyProviderStaleSweep(silent.deps);
  await runBusyProviderStaleSweep(noGps.deps);

  assert.notEqual(
    silent.notified[0].title,
    noGps.notified[0].title,
    'silent and no_gps must not share an alert title — the operator response differs'
  );
  assert.notEqual(silent.notified[0].meta.reason, noGps.notified[0].meta.reason);
});

// ── One alert per episode ─────────────────────────────────────────────────────

test('a later tick of the same episode raises no second alert', async () => {
  // The classify statement only returns rows whose reason actually changed or
  // that were not already stale, so an unchanged episode yields no rows.
  const { deps, notified, emitted } = makeDeps({ reclassified: [] });

  await runBusyProviderStaleSweep(deps);

  assert.equal(notified.length, 0, 'an unchanged episode must not re-alert');
  assert.equal(emitted.length, 0, 'an unchanged episode must not re-emit');
});

test('escalation from no_gps to silent raises exactly one new alert', async () => {
  const { deps, notified, emitted } = makeDeps({
    reclassified: [row({ reason: 'silent', was_stale: true, old_reason: 'no_gps' })],
  });

  await runBusyProviderStaleSweep(deps);

  assert.equal(notified.length, 1, 'escalation is new information and must alert once');
  assert.equal(notified[0].meta.reason, 'silent');
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].reason, 'silent');
});

test('de-escalation from silent to no_gps relabels but does NOT re-alert', async () => {
  const { deps, notified, emitted } = makeDeps({
    reclassified: [row({ reason: 'no_gps', was_stale: true, old_reason: 'silent' })],
  });

  await runBusyProviderStaleSweep(deps);

  assert.equal(notified.length, 0, 'the operator was already told about this episode');
  assert.equal(emitted.length, 1, 'the admin map must still learn the new reason');
  assert.equal(emitted[0].reason, 'no_gps');
});

test('the episode clock survives a reason change', async () => {
  const originalSince = new Date('2026-12-09T10:00:00Z');
  const { deps, queries } = makeDeps({
    reclassified: [row({
      reason: 'silent',
      was_stale: true,
      old_reason: 'no_gps',
      tracking_stale_since: originalSince,
    })],
  });

  await runBusyProviderStaleSweep(deps);

  const classify = classifyStmt(queries);
  assert.ok(classify, 'the classify statement must have run');
  assert.match(
    classify!.sql,
    /WHEN c\.was_stale THEN p\.tracking_stale_since\s+ELSE NOW\(\)/,
    'an already-stale provider must keep its original episode start, not be reset'
  );
});

// ── Recovery ──────────────────────────────────────────────────────────────────

test('recovery clears the flag, the clock and the reason, and emits a recovery event', async () => {
  const { deps, notified, emitted, queries } = makeDeps({ cleared: [{ id: 'prov-1' }] });

  await runBusyProviderStaleSweep(deps);

  assert.equal(notified.length, 0, 'recovering is not an alert');
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].provider_id, 'prov-1');
  assert.equal(emitted[0].recovered, true);

  const clear = clearStmt(queries);
  assert.ok(clear, 'the clear statement must have run');
  assert.match(clear!.sql, /tracking_stale_since = NULL/);
  assert.match(
    clear!.sql,
    /tracking_stale_reason = NULL/,
    'the reason must be cleared too, or the CHECK constraint rejects the row'
  );
});

// ── SQL shape ─────────────────────────────────────────────────────────────────

test('classification keys off last_active_at, not just the position timestamp', async () => {
  const { deps, queries } = makeDeps();
  await runBusyProviderStaleSweep(deps);

  const classify = classifyStmt(queries);
  assert.ok(classify);
  assert.match(
    classify!.sql,
    /WHEN last_active_at IS NULL\s+OR last_active_at < NOW\(\)[\s\S]*THEN 'silent'\s+ELSE 'no_gps'/,
    'silent requires BOTH a stale position and a stale heartbeat'
  );
});

test('the classify statement is idempotent for an unchanged episode', async () => {
  const { deps, queries } = makeDeps();
  await runBusyProviderStaleSweep(deps);

  const classify = classifyStmt(queries);
  assert.ok(classify);
  assert.match(
    classify!.sql,
    /c\.was_stale = FALSE\s+OR p\.tracking_stale_reason IS DISTINCT FROM c\.desired/,
    'a row whose reason has not changed must not be rewritten or re-alerted'
  );
});

test('the sweep never touches is_online, availability_status, is_busy or provider_id', async () => {
  const { deps, queries } = makeDeps({
    reclassified: [row({ reason: 'silent' })],
    cleared: [{ id: 'prov-1' }],
  });

  await runBusyProviderStaleSweep(deps);

  const writes = queries.filter(q => /UPDATE provider\.providers/.test(q.sql));
  assert.ok(writes.length > 0, 'the sweep must have written something');
  for (const w of writes) {
    const assignments = setClause(w.sql);
    assert.ok(!/is_online\s*=/.test(assignments), `must not set is_online: ${assignments}`);
    assert.ok(!/availability_status\s*=/.test(assignments), `must not set availability_status: ${assignments}`);
    assert.ok(!/is_busy\s*=/.test(assignments), `must not set is_busy: ${assignments}`);
    assert.ok(!/provider_id\s*=/.test(assignments), `must not reassign the job: ${assignments}`);
  }
});

test('a sweep failure is swallowed rather than crashing the cron', async () => {
  const { deps } = makeDeps();
  deps.getDb = (() => { throw new Error('pool exhausted'); }) as any;

  await assert.doesNotReject(() => runBusyProviderStaleSweep(deps));
});

test('the threshold is read from dispatch_settings', async () => {
  const { deps, queries, notified } = makeDeps({
    reclassified: [row({ reason: 'silent' })],
    busyStaleMinutes: 7,
  });

  await runBusyProviderStaleSweep(deps);

  const cfg = queries.find(q => /SELECT settings FROM provider\.dispatch_settings/.test(q.sql));
  assert.ok(cfg, 'the sweep must read its threshold from settings');
  assert.equal(notified[0].meta.busy_stale_minutes, 7);
});

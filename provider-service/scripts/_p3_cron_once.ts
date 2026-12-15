/**
 * One-shot verification of the busy-provider stale sweep against a REAL
 * database, not the injected fakes the unit tests use.
 *
 * The unit tests prove the alert decision logic. They cannot prove that the
 * SQL actually runs, that the RETURNING column names match what the TypeScript
 * reads, or that the CHECK constraint accepts what the sweep writes. This
 * script closes that gap.
 *
 * It seeds five providers covering every branch, runs the sweep once, then
 * walks the episode state machine (repeat tick, escalation, de-escalation,
 * recovery) and asserts the one-alert-per-episode contract at each step.
 *
 * Run with DATABASE_URL pointed at the throwaway database.
 */
import { getDb } from '../src/config/db';
import { runBusyProviderStaleSweep } from '../src/utils/busyProviderStaleCron';

const pool = getDb();

const emitted: any[] = [];
const notified: any[] = [];

const deps = {
  emitProviderTrackingStale: ((data: any) => {
    emitted.push(data);
  }) as any,
  sendAdminNotification: (async (title: string, message: string, kind: string, meta: any) => {
    notified.push({ title, message, kind, meta });
  }) as any,
};

const ROWS = {
  silent: {
    id: '11111111-1111-4111-8111-111111111111',
    code: 'P-SILENT',
    // No position AND no heartbeat: the app is gone.
    loc: "NOW() - INTERVAL '10 minutes'",
    active: "NOW() - INTERVAL '10 minutes'",
    busy: true,
    stale: false,
    reason: null,
  },
  no_gps: {
    id: '22222222-2222-4222-8222-222222222222',
    code: 'P-NOGPS',
    // No position, but the app is still heartbeating.
    loc: "NOW() - INTERVAL '10 minutes'",
    active: "NOW() - INTERVAL '10 seconds'",
    busy: true,
    stale: false,
    reason: null,
  },
  fresh: {
    id: '33333333-3333-4333-8333-333333333333',
    code: 'P-FRESH',
    loc: "NOW() - INTERVAL '10 seconds'",
    active: "NOW() - INTERVAL '10 seconds'",
    busy: true,
    stale: false,
    reason: null,
  },
  idle: {
    id: '44444444-4444-4444-8444-444444444444',
    code: 'P-IDLE',
    loc: "NOW() - INTERVAL '10 minutes'",
    active: "NOW() - INTERVAL '10 minutes'",
    busy: false,
    stale: false,
    reason: null,
  },
  already: {
    id: '55555555-5555-4555-8555-555555555555',
    code: 'P-ALREADY',
    // Already inside an episode, unchanged since the last tick.
    loc: "NOW() - INTERVAL '10 minutes'",
    active: "NOW() - INTERVAL '10 minutes'",
    busy: true,
    stale: true,
    reason: 'silent',
  },
} as const;

let failures = 0;
const check = (label: string, actual: unknown, expected: unknown) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `  (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`}`);
};

const seed = async () => {
  for (const r of Object.values(ROWS)) {
    await pool.query(
      `INSERT INTO auth.users (id, name, role, phone, status, auth_provider)
       VALUES ($1, $2, 'provider', $3, 'active', 'local')
       ON CONFLICT (id) DO NOTHING`,
      [r.id, r.code, `9000${r.id.slice(0, 4)}`],
    );
  }
  for (const r of Object.values(ROWS)) {
    await pool.query(
      `INSERT INTO provider.providers
         (id, user_id, provider_code, is_busy, is_online, availability_status,
          live_location_updated_at, last_active_at,
          tracking_stale, tracking_stale_reason, tracking_stale_since)
       VALUES ($1, $1, $2, $3, TRUE, 'busy',
               ${r.loc}, ${r.active}, $4, $5,
               CASE WHEN $4 THEN NOW() - INTERVAL '30 minutes' ELSE NULL END)
       ON CONFLICT (id) DO UPDATE
         SET is_busy = EXCLUDED.is_busy,
             live_location_updated_at = EXCLUDED.live_location_updated_at,
             last_active_at = EXCLUDED.last_active_at,
             tracking_stale = EXCLUDED.tracking_stale,
             tracking_stale_reason = EXCLUDED.tracking_stale_reason,
             tracking_stale_since = EXCLUDED.tracking_stale_since`,
      [r.id, r.code, r.busy, r.stale, r.reason],
    );
  }
};

const state = async () => {
  const res = await pool.query(
    `SELECT provider_code, tracking_stale, tracking_stale_reason,
            tracking_stale_since, is_busy
       FROM provider.providers
      WHERE provider_code = ANY($1)
      ORDER BY provider_code`,
    [Object.values(ROWS).map(r => r.code)],
  );
  return res.rows;
};

const tick = async (label: string) => {
  emitted.length = 0;
  notified.length = 0;
  await runBusyProviderStaleSweep(deps);
  console.log(`\n── ${label} ─────────────────────────────────────────`);
  console.log(`  emits:   ${JSON.stringify(emitted)}`);
  console.log(`  alerts:  ${JSON.stringify(notified.map(n => ({ title: n.title, reason: n.meta?.reason })))}`);
  return { emits: [...emitted], alerts: [...notified] };
};

const main = async () => {
  console.log('=== seeding ===');
  await seed();
  console.log(JSON.stringify(await state(), null, 2));

  // ── Tick 1: two new episodes ───────────────────────────────────────────
  const t1 = await tick('tick 1 — fresh sweep');
  check('tick1 emits 2', t1.emits.length, 2);
  check('tick1 alerts 2', t1.alerts.length, 2);
  check(
    'tick1 silent title',
    t1.alerts.find(a => a.meta?.reason === 'silent')?.title,
    'Partner Unreachable On Job',
  );
  check(
    'tick1 no_gps title',
    t1.alerts.find(a => a.meta?.reason === 'no_gps')?.title,
    'Partner Has No GPS Fix On Job',
  );
  let s = await state();
  const byCode = (rows: any[]) => Object.fromEntries(rows.map(r => [r.provider_code, r]));
  let m = byCode(s);
  check('P-SILENT flagged silent', [m['P-SILENT'].tracking_stale, m['P-SILENT'].tracking_stale_reason], [true, 'silent']);
  check('P-NOGPS flagged no_gps', [m['P-NOGPS'].tracking_stale, m['P-NOGPS'].tracking_stale_reason], [true, 'no_gps']);
  check('P-FRESH untouched', m['P-FRESH'].tracking_stale, false);
  check('P-IDLE untouched', m['P-IDLE'].tracking_stale, false);
  check('P-ALREADY keeps silent', m['P-ALREADY'].tracking_stale_reason, 'silent');
  check('P-ALREADY episode clock preserved', m['P-ALREADY'].tracking_stale_since !== null, true);

  // ── Tick 2: nothing changed — must be silent (no alert storm) ──────────
  const t2 = await tick('tick 2 — unchanged (must not re-alert)');
  check('tick2 emits 0', t2.emits.length, 0);
  check('tick2 alerts 0', t2.alerts.length, 0);

  // ── Tick 3: escalation no_gps -> silent ─────────────────────────────────
  await pool.query(
    `UPDATE provider.providers SET last_active_at = NOW() - INTERVAL '10 minutes'
      WHERE provider_code = 'P-NOGPS'`,
  );
  const before3 = byCode(await state())['P-NOGPS'].tracking_stale_since;
  const t3 = await tick('tick 3 — escalation no_gps -> silent');
  check('tick3 alerts 1', t3.alerts.length, 1);
  check('tick3 alert is silent', t3.alerts[0]?.meta?.reason, 'silent');
  m = byCode(await state());
  check('P-NOGPS relabelled silent', m['P-NOGPS'].tracking_stale_reason, 'silent');
  check(
    'P-NOGPS episode clock NOT reset by escalation',
    new Date(m['P-NOGPS'].tracking_stale_since).getTime(),
    new Date(before3).getTime(),
  );

  // ── Tick 4: de-escalation silent -> no_gps (relabel, no alert) ─────────
  await pool.query(
    `UPDATE provider.providers SET last_active_at = NOW()
      WHERE provider_code = 'P-SILENT'`,
  );
  const before4 = byCode(await state())['P-SILENT'].tracking_stale_since;
  const t4 = await tick('tick 4 — de-escalation silent -> no_gps');
  check('tick4 emits 1', t4.emits.length, 1);
  check('tick4 alerts 0', t4.alerts.length, 0);
  m = byCode(await state());
  check('P-SILENT relabelled no_gps', m['P-SILENT'].tracking_stale_reason, 'no_gps');
  check(
    'P-SILENT episode clock NOT reset by de-escalation',
    new Date(m['P-SILENT'].tracking_stale_since).getTime(),
    new Date(before4).getTime(),
  );

  // ── Tick 5: recovery — a real fix arrives ──────────────────────────────
  await pool.query(
    `UPDATE provider.providers SET live_location_updated_at = NOW()
      WHERE provider_code = 'P-NOGPS'`,
  );
  const t5 = await tick('tick 5 — recovery');
  check('tick5 emits 1 recovered', [t5.emits.length, t5.emits[0]?.recovered], [1, true]);
  check('tick5 alerts 0', t5.alerts.length, 0);
  m = byCode(await state());
  check('P-NOGPS cleared', [m['P-NOGPS'].tracking_stale, m['P-NOGPS'].tracking_stale_reason, m['P-NOGPS'].tracking_stale_since], [false, null, null]);

  // ── Assignment integrity ────────────────────────────────────────────────
  s = await state();
  const busy = s.filter(r => r.provider_code !== 'P-IDLE').map(r => r.is_busy);
  check('busy partners still busy (assignment untouched)', busy, [true, true, true, true]);

  console.log(`\n=== ${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`} ===`);
  await pool.end();
  process.exit(failures === 0 ? 0 : 1);
};

main().catch(async err => {
  console.error('FATAL:', err);
  try { await pool.end(); } catch (_) {}
  process.exit(1);
});

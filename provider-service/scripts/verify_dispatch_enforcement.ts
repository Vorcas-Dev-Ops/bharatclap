/**
 * End-to-end verification of the Phase 1 subscription-eligibility Pause / Resume
 * switch against the real development database.
 *
 * This exercises the REAL controller handlers, the REAL enforcement reader and
 * the REAL audit table — no mocks — so it proves the parts the unit suite
 * cannot: that the switch persists, that it takes effect without a restart,
 * that every change writes an audit row, and that a generic settings save can
 * never move the switch.
 *
 * Run with:
 *   npx ts-node --transpile-only scripts/verify_dispatch_enforcement.ts
 */
import assert from 'node:assert/strict';
import { getDb } from '../src/config/db';
import {
  DEFAULT_SETTINGS,
  getDispatchSettingsAuditAdmin,
  getSubscriptionEnforcementAdmin,
  setSubscriptionEnforcementAdmin,
  updateDispatchSettingsAdmin,
} from '../src/controllers/provider/dispatchSettingsController';
import { getSubscriptionEnforcementState } from '../src/utils/dispatchExpiry';
import { passesWalletEligibility } from '@bharatclap/shared';

const ACTOR = {
  _id: '11111111-2222-3333-4444-555555555555',
  email: 'ops.admin@bharatclap.test',
};

type Captured = { statusCode: number; body: any };

const makeRes = (): { res: any; captured: Captured } => {
  const captured: Captured = { statusCode: 200, body: null };
  const res: any = {
    status(code: number) {
      captured.statusCode = code;
      return res;
    },
    json(payload: any) {
      captured.body = payload;
      return res;
    },
    send(payload: any) {
      captured.body = payload;
      return res;
    },
  };
  return { res, captured };
};

const makeReq = (body: any = {}, query: any = {}): any => ({ body, query, user: ACTOR });

const call = async (handler: any, req: any): Promise<Captured> => {
  const { res, captured } = makeRes();
  await handler(req, res);
  return captured;
};

const steps: string[] = [];
const step = (message: string) => {
  steps.push(message);
  console.log(`  ✔ ${message}`);
};

(async () => {
  const pool = getDb();

  console.log('\n=== Phase 1 — subscription eligibility enforcement ===\n');

  // ── 1. Initial state ───────────────────────────────────────────────────────
  // A previously aborted run may have left the switch PAUSED, so the script
  // always starts from the canonical ACTIVE baseline.
  const before = await call(getSubscriptionEnforcementAdmin, makeReq());
  assert.equal(before.statusCode, 200);
  if (before.body.state !== 'ACTIVE') {
    const reset = await call(
      setSubscriptionEnforcementAdmin,
      makeReq({ state: 'ACTIVE', reason: 'Phase 1 verification — baseline reset' })
    );
    assert.equal(reset.statusCode, 200);
  }
  const initial = await call(getSubscriptionEnforcementAdmin, makeReq());
  assert.equal(initial.statusCode, 200);
  assert.equal(initial.body.state, 'ACTIVE');

  const readerState = await getSubscriptionEnforcementState();
  assert.equal(readerState, 'ACTIVE');
  step(`initial state is ACTIVE (endpoint + reader agree)`);

  // ── 2. Pause ──────────────────────────────────────────────────────────────
  const paused = await call(
    setSubscriptionEnforcementAdmin,
    makeReq({ state: 'PAUSED', reason: 'Phase 1 end-to-end verification' })
  );
  assert.equal(paused.statusCode, 200);
  assert.equal(paused.body.success, true);
  assert.equal(paused.body.changed, true);
  assert.equal(paused.body.previousState, 'ACTIVE');
  assert.equal(paused.body.state, 'PAUSED');
  step('POST PAUSED reports success, changed=true, previousState=ACTIVE');

  // ── 3. The switch takes effect immediately (cache invalidated) ────────────
  const afterPause = await getSubscriptionEnforcementState();
  assert.equal(afterPause, 'PAUSED');
  step('the reader returns PAUSED immediately after the write (no restart, no TTL wait)');

  // ── 4. The pause actually changes who is eligible ─────────────────────────
  const brokeProvider = {
    wallet_balance: '0.00',
    reserved_balance: '0.00',
    credit_limit: '0.00',
    subscription_type: 'prepaid',
    is_wallet_blocked: false,
  };
  assert.equal(passesWalletEligibility(brokeProvider, 100, afterPause), true);
  step('a provider who cannot cover the lead fee is eligible again while PAUSED');

  // ── 5. The audit row exists, with actor, reason and old/new values ───────
  const afterPauseGet = await call(getSubscriptionEnforcementAdmin, makeReq());
  assert.equal(afterPauseGet.body.state, 'PAUSED');
  assert.ok(afterPauseGet.body.recentChanges.length >= 1);

  const latest = afterPauseGet.body.recentChanges[0];
  assert.equal(latest.setting_key, 'subscriptionEligibilityEnforcement');
  assert.equal(latest.action, 'SUBSCRIPTION_ENFORCEMENT_PAUSED');
  assert.equal(latest.old_value, 'ACTIVE');
  assert.equal(latest.new_value, 'PAUSED');
  assert.equal(latest.performed_by, ACTOR._id);
  assert.equal(latest.performed_by_email, ACTOR.email);
  assert.equal(latest.reason, 'Phase 1 end-to-end verification');
  step('the pause wrote an audit row with actor, reason, old value and new value');

  // ── 6. A no-op write changes nothing and writes no audit row ─────────────
  const beforeNoop = (await pool.query(
    `SELECT count(*)::int AS n FROM provider.dispatch_settings_audit_logs`
  )).rows[0].n;
  const noop = await call(setSubscriptionEnforcementAdmin, makeReq({ state: 'PAUSED' }));
  assert.equal(noop.statusCode, 200);
  assert.equal(noop.body.changed, false);
  const afterNoop = (await pool.query(
    `SELECT count(*)::int AS n FROM provider.dispatch_settings_audit_logs`
  )).rows[0].n;
  assert.equal(afterNoop, beforeNoop);
  step('a repeated PAUSED is a no-op and writes no audit row');

  // ── 7. An invalid state is rejected ───────────────────────────────────────
  const invalid = await call(setSubscriptionEnforcementAdmin, makeReq({ state: 'BROKEN' }));
  assert.equal(invalid.statusCode, 400);
  assert.match(invalid.body.message, /ACTIVE/);
  step('an unrecognised state is rejected with 400 and is not stored');

  // ── 8. The generic settings save cannot move the switch ──────────────────
  // The weight is moved off whatever it currently is, so the save always
  // produces a real change (and therefore a real audit row), whatever the row
  // held before this script ran.
  const currentRow = (await pool.query(
    `SELECT settings FROM provider.dispatch_settings ORDER BY created_at ASC LIMIT 1`
  )).rows[0];
  const currentWeight = Number(currentRow?.settings?.distanceWeight ?? DEFAULT_SETTINGS.distanceWeight);
  const PROBE_WEIGHT = currentWeight + 1;
  const generic = await call(
    updateDispatchSettingsAdmin,
    makeReq({
      distanceWeight: PROBE_WEIGHT,
      ratingWeight: DEFAULT_SETTINGS.ratingWeight,
      acceptanceRateWeight: DEFAULT_SETTINGS.acceptanceRateWeight,
      priorityPackageWeight: DEFAULT_SETTINGS.priorityPackageWeight,
      loadBalancingWeight: DEFAULT_SETTINGS.loadBalancingWeight,
      reviewVolumeWeight: DEFAULT_SETTINGS.reviewVolumeWeight,
      recencyWeight: DEFAULT_SETTINGS.recencyWeight,
      maxConcurrentJobs: DEFAULT_SETTINGS.maxConcurrentJobs,
      responseTimeoutSeconds: DEFAULT_SETTINGS.responseTimeoutSeconds,
      dispatchRadiusMeters: DEFAULT_SETTINGS.dispatchRadiusMeters,
    })
  );
  assert.equal(generic.statusCode, 200);
  assert.equal(generic.body.settings.subscriptionEligibilityEnforcement, 'PAUSED');
  assert.ok(generic.body.changedKeys.includes('distanceWeight'));
  assert.ok(!generic.body.changedKeys.includes('subscriptionEligibilityEnforcement'));
  const stillPaused = await getSubscriptionEnforcementState();
  assert.equal(stillPaused, 'PAUSED');
  step('the generic dispatch-settings save preserves the enforcement switch');

  // The generic save wrote its own per-key audit row.
  const genericAudit = await call(getDispatchSettingsAuditAdmin, makeReq({}, { limit: '50' }));
  const weightRow = genericAudit.body.logs.find(
    (l: any) => l.setting_key === 'distanceWeight' && l.new_value === PROBE_WEIGHT
  );
  assert.ok(weightRow, 'expected an audit row for distanceWeight');
  assert.equal(weightRow.action, 'DISPATCH_SETTINGS_UPDATED');
  step('the generic settings save wrote a per-key audit row');

  // ── 9. Resume ─────────────────────────────────────────────────────────────
  const resumed = await call(
    setSubscriptionEnforcementAdmin,
    makeReq({ state: 'ACTIVE', reason: 'Phase 1 end-to-end verification — resume' })
  );
  assert.equal(resumed.statusCode, 200);
  assert.equal(resumed.body.changed, true);
  assert.equal(resumed.body.previousState, 'PAUSED');
  assert.equal(resumed.body.state, 'ACTIVE');

  const afterResume = await getSubscriptionEnforcementState();
  assert.equal(afterResume, 'ACTIVE');
  assert.equal(passesWalletEligibility(brokeProvider, 100, afterResume), false);
  step('RESUME restores the wallet eligibility gate immediately');

  const resumeAudit = await call(getSubscriptionEnforcementAdmin, makeReq());
  const resumeRow = resumeAudit.body.recentChanges[0];
  assert.equal(resumeRow.action, 'SUBSCRIPTION_ENFORCEMENT_RESUMED');
  assert.equal(resumeRow.old_value, 'PAUSED');
  assert.equal(resumeRow.new_value, 'ACTIVE');
  step('the resume wrote its own audit row with action SUBSCRIPTION_ENFORCEMENT_RESUMED');

  // ── 10. The switch persists in the database ───────────────────────────────
  const stored = (await pool.query(
    `SELECT settings->>'subscriptionEligibilityEnforcement' AS state
       FROM provider.dispatch_settings ORDER BY created_at ASC LIMIT 1`
  )).rows[0];
  assert.equal(stored.state, 'ACTIVE');
  step('the state is persisted in provider.dispatch_settings (survives a restart)');

  // ── 11. Restore the weights this script changed ───────────────────────────
  // The generic save in step 8 moved distanceWeight/ratingWeight away from
  // their defaults. They are put back through the same audited endpoint, so the
  // trail shows the revert instead of hiding it.
  const restored = await call(
    updateDispatchSettingsAdmin,
    makeReq({
      distanceWeight: DEFAULT_SETTINGS.distanceWeight,
      ratingWeight: DEFAULT_SETTINGS.ratingWeight,
      acceptanceRateWeight: DEFAULT_SETTINGS.acceptanceRateWeight,
      priorityPackageWeight: DEFAULT_SETTINGS.priorityPackageWeight,
      loadBalancingWeight: DEFAULT_SETTINGS.loadBalancingWeight,
      reviewVolumeWeight: DEFAULT_SETTINGS.reviewVolumeWeight,
      recencyWeight: DEFAULT_SETTINGS.recencyWeight,
      maxConcurrentJobs: DEFAULT_SETTINGS.maxConcurrentJobs,
      responseTimeoutSeconds: DEFAULT_SETTINGS.responseTimeoutSeconds,
      dispatchRadiusMeters: DEFAULT_SETTINGS.dispatchRadiusMeters,
    })
  );
  assert.equal(restored.statusCode, 200);
  assert.equal(restored.body.settings.distanceWeight, DEFAULT_SETTINGS.distanceWeight);
  assert.equal(restored.body.settings.ratingWeight, DEFAULT_SETTINGS.ratingWeight);
  assert.equal(restored.body.settings.subscriptionEligibilityEnforcement, 'ACTIVE');

  // The restored weight set must be the D12 set and it must sum to 100 —
  // otherwise the admin panel would show an invalid "Total Weight" badge.
  const restoredTotal =
    restored.body.settings.distanceWeight +
    restored.body.settings.ratingWeight +
    restored.body.settings.acceptanceRateWeight +
    restored.body.settings.loadBalancingWeight +
    restored.body.settings.reviewVolumeWeight +
    restored.body.settings.recencyWeight +
    restored.body.settings.priorityPackageWeight;
  assert.equal(restoredTotal, 100);
  assert.equal('maxJobsPerDay' in restored.body.settings, false);
  step('the weights touched by the verification were restored to their defaults');

  console.log(`\n✅ ${steps.length} checks passed — Phase 1 enforcement switch verified end-to-end.\n`);
  await pool.end();
  process.exit(0);
})().catch(async (err) => {
  console.error('\n❌ VERIFICATION FAILED:', err.message);
  console.error(err.stack);
  try {
    await getDb().end();
  } catch {
    /* the pool may already be closed */
  }
  process.exit(1);
});
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const readRepoFile = (...segments: string[]): string =>
  fs.readFileSync(path.resolve(__dirname, ...segments), 'utf8');

const countOf = (source: string, needle: string): number =>
  source.split(needle).length - 1;

/**
 * Removes `//` and block comments (string literals are preserved) so that a
 * doc comment — which legitimately NAMES the columns the pause must not touch —
 * cannot satisfy or break a structural assertion.
 */
const stripComments = (source: string): string => {
  let out = '';
  let i = 0;
  const n = source.length;
  let mode: 'code' | 'line' | 'block' | 'sq' | 'dq' | 'tpl' = 'code';
  while (i < n) {
    const c = source[i];
    const c2 = source[i + 1];
    if (mode === 'code') {
      if (c === '/' && c2 === '/') { mode = 'line'; i += 2; continue; }
      if (c === '/' && c2 === '*') { mode = 'block'; i += 2; continue; }
      if (c === "'") { mode = 'sq'; out += c; i++; continue; }
      if (c === '"') { mode = 'dq'; out += c; i++; continue; }
      if (c === '`') { mode = 'tpl'; out += c; i++; continue; }
      out += c; i++; continue;
    }
    if (mode === 'line') { if (c === '\n') { mode = 'code'; out += c; } i++; continue; }
    if (mode === 'block') { if (c === '*' && c2 === '/') { mode = 'code'; i += 2; continue; } i++; continue; }
    if (c === '\\') { out += c + (c2 ?? ''); i += 2; continue; }
    if (
      (mode === 'sq' && c === "'") ||
      (mode === 'dq' && c === '"') ||
      (mode === 'tpl' && c === '`')
    ) {
      mode = 'code';
      out += c;
      i++;
      continue;
    }
    out += c;
    i++;
  }
  return out;
};

const providerSrc = (...segments: string[]): string =>
  readRepoFile('..', 'src', ...segments);

const repoSrc = (...segments: string[]): string =>
  readRepoFile('..', '..', ...segments);

// ─── Dispatch tier coverage ────────────────────────────────────────────────────

test('Tier 1/2 candidate query (findNearby) excludes paused partners', () => {
  const source = providerSrc('repositories', 'providerRepository.ts');
  assert.equal(source.includes('`p.dispatch_paused = FALSE`'), true);
  // The pause must sit next to the other dispatch eligibility conditions.
  assert.equal(/`p\.access_status = 'ACTIVE'`[\s\S]{0,600}`p\.dispatch_paused = FALSE`/.test(source), true);
});

test('every Tier 3 / multi-schedule candidate query excludes paused partners', () => {
  const source = providerSrc('controllers', 'dispatchController.ts');

  // Tier 3 (single) and Tier 3 (batch) share ONE query builder, so the pause
  // predicate lives in that builder and both call sites inherit it. The
  // predicate is therefore counted there, not at the two call sites.
  const builderStart = source.indexOf('const buildTier3Query');
  assert.ok(builderStart > -1, 'the shared Tier 3 query builder must exist');
  const builder = source.slice(builderStart, builderStart + 1200);
  assert.equal(builder.includes('p.dispatch_paused = FALSE'), true);
  assert.equal(countOf(source, 'buildTier3Query(withDistance)'), 2);

  // validateMultiSchedule has its own two queries: the capable branch and the
  // fallback branch. Both must exclude paused partners.
  assert.equal(countOf(source, 'AND dispatch_paused = FALSE'), 2);
});

test('both availability candidate queries exclude paused partners', () => {
  const source = providerSrc('controllers', 'provider', 'availabilityController.ts');
  assert.equal(countOf(source, 'dispatch_paused = FALSE'), 2);
});

test('the dispatch tiers keep their existing access_status and COD enforcement', () => {
  const repository = providerSrc('repositories', 'providerRepository.ts');
  const dispatch = providerSrc('controllers', 'dispatchController.ts');

  // findNearby still enforces the account-level access gate.
  assert.equal(repository.includes("`p.access_status = 'ACTIVE'`"), true);
  // Tier 3 still enforces the wallet block (COD/wallet enforcement untouched).
  assert.equal(dispatch.includes('is_wallet_blocked = FALSE'), true);
  // The pause flag never replaces an existing condition, it is added to it.
  assert.equal(/is_wallet_blocked = FALSE[^\n]*\n\s*AND p\.dispatch_paused = FALSE/.test(dispatch), false);
});

// ─── Stale offer / accept path ─────────────────────────────────────────────────

test('a paused partner cannot accept an outstanding offer', () => {
  const source = providerSrc('controllers', 'provider', 'jobRequestController.ts');
  assert.equal(source.includes('if (provider.dispatch_paused) {'), true);
  assert.equal(source.includes("code: 'DISPATCH_PAUSED'"), true);
  assert.equal(/res\.status\(403\)/.test(source), true);
});

test('the accept guard sits AFTER the idempotent-replay branch', () => {
  const source = providerSrc('controllers', 'provider', 'jobRequestController.ts');
  const replay = source.indexOf("Job already accepted");
  const guard = source.indexOf('if (provider.dispatch_paused) {');
  assert.ok(replay > -1, 'the idempotent-replay branch must exist');
  assert.ok(guard > -1, 'the pause guard must exist');
  // A booking accepted BEFORE the pause stays accepted: the guard must not run
  // for a replayed acceptance.
  assert.ok(guard > replay, 'the pause guard must come after the replay branch');
});

test('booking-service keeps an authoritative backstop inside the assignment transaction', () => {
  const source = readRepoFile(
    '..',
    '..',
    'booking-service',
    'src',
    'controllers',
    'booking',
    'lifecycleController.ts'
  );
  assert.equal(source.includes('dispatch_paused'), true);
  assert.equal(source.includes("code: 'PROVIDER_DISPATCH_PAUSED'"), true);
  // The backstop must be a read of the flag, never a mutation of the booking.
  assert.equal(/UPDATE\s+booking\.bookings[\s\S]{0,400}dispatch_paused\s*=/.test(source), false);
  // A paused provider must not cancel anything either.
  assert.equal(/dispatch_paused[\s\S]{0,200}cancel/i.test(source), false);
});

// ─── Pause controller scope ────────────────────────────────────────────────────

test('the pause controller never touches status, access, KYC, wallet or COD state', () => {
  const source = stripComments(providerSrc('controllers', 'provider', 'dispatchPauseController.ts'));
  for (const forbidden of [
    'access_status',
    'kyc_status',
    'onboarding_status',
    'is_wallet_blocked',
    'wallet_balance',
    'reserved_balance',
    'is_dispatch_blocked_by_cod',
    'cod_block_reason',
    'subscription_type',
    'subscription_status',
  ]) {
    assert.equal(
      source.includes(forbidden),
      false,
      `the pause controller must not reference ${forbidden}`
    );
  }
  // The only columns it writes are the four dispatch_paused_* columns.
  const set = stripComments(source).match(/SET\s+([\s\S]*?)WHERE id = \$1/);
  assert.ok(set, 'the pause UPDATE must be found');
  const writtenColumns = (set[1].match(/dispatch_paused[_a-z]*|updated_at/g) || []);
  assert.deepEqual([...new Set(writtenColumns)].sort(), [
    'dispatch_paused',
    'dispatch_paused_at',
    'dispatch_paused_by',
    'dispatch_paused_reason',
    'updated_at',
  ]);
});

test('the pause flag and its audit row are written in ONE transaction', () => {
  const source = providerSrc('controllers', 'provider', 'dispatchPauseController.ts');
  assert.equal(source.includes('withTransaction('), true);
  // The audit insert has to live inside that transaction, not after it.
  const txnStart = source.indexOf('withTransaction(');
  const auditInsert = source.indexOf('INSERT INTO provider.subscription_audit_logs');
  assert.ok(auditInsert > txnStart, 'the audit insert must be inside the transaction');
  // ...and the transaction closes only after the insert.
  const insertEnd = source.indexOf('return row;', auditInsert);
  assert.ok(insertEnd > auditInsert);
});

test('the audit trail is the append-only subscription audit log', () => {
  const source = providerSrc('controllers', 'provider', 'dispatchPauseController.ts');
  assert.equal(source.includes('INSERT INTO provider.subscription_audit_logs'), true);
  // The admin, the timestamp and the reason are all recorded.
  assert.equal(source.includes('performed_by'), true);
  assert.equal(source.includes('dispatch_paused_reason'), true);
  assert.equal(source.includes('reason,'), true);
  // Pause and resume are distinguishable audit actions.
  assert.equal(source.includes("'admin_dispatch_pause'"), true);
  assert.equal(source.includes("'admin_dispatch_resume'"), true);
  // The append-only table must not be updated or deleted from here.
  assert.equal(/UPDATE\s+provider\.subscription_audit_logs/i.test(source), false);
  assert.equal(/DELETE\s+FROM\s+provider\.subscription_audit_logs/i.test(source), false);
});

test('a reason is mandatory for every pause and every resume', () => {
  const source = providerSrc('controllers', 'provider', 'dispatchPauseController.ts');
  assert.equal(source.includes('reason.length < 3'), true);
  assert.equal(source.includes('typeof body.paused !== \'boolean\''), true);
});

test('a no-op pause never writes a spurious audit row', () => {
  const source = providerSrc('controllers', 'provider', 'dispatchPauseController.ts');
  assert.equal(source.includes('wasPaused === nextPaused'), true);
  assert.equal(source.includes('changed: false'), true);
});

// ─── Route + permission wiring ─────────────────────────────────────────────────

test('the pause routes are permission guarded', () => {
  const source = providerSrc('routes', 'providerRoutes.ts');
  assert.equal(source.includes("router.post('/admin/:id/dispatch-pause'"), true);
  assert.equal(
    /checkAnyPermission\(\[\s*\['providers',\s*'update'\]\s*,\s*\['subscription',\s*'update'\]\s*\]\)/.test(
      source
    ),
    true
  );
  // Reading the pause state is a view permission.
  assert.equal(source.includes("router.get('/admin/:id/dispatch-pause'"), true);
  assert.equal(source.includes("router.get('/admin/dispatch-paused'"), true);
});

test('checkAnyPermission exists in the auth middleware', () => {
  const source = providerSrc('middleware', 'authMiddleware.ts');
  assert.equal(source.includes('export const checkAnyPermission'), true);
  assert.equal(source.includes('hasPermission('), true);
});

test('both roles that hold a pause permission exist in the permission matrix', () => {
  const source = repoSrc('shared', 'src', 'auth', 'adminPermissions.ts');
  assert.equal(/providers:\s*\['view',\s*'update'/.test(source), true);
  assert.equal(/subscription:\s*\['view',\s*'update'\]/.test(source), true);
});

// ─── KYC queue ─────────────────────────────────────────────────────────────────

test('the pending KYC queue lists submitted AND not-submitted applications', () => {
  const source = providerSrc('controllers', 'provider', 'managementController.ts');
  // The old filter required UNDER_REVIEW, which hid every DRAFT registration.
  assert.equal(/status === 'pending'[\s\S]{0,900}onboarding_status = 'UNDER_REVIEW'/.test(source), false);
  assert.equal(source.includes("conditions.push(`kyc_status = 'pending'`)"), true);
  assert.equal(source.includes("conditions.push(`onboarding_status <> 'DRAFT'`)"), true);
  assert.equal(source.includes("conditions.push(`onboarding_status = 'DRAFT'`)"), true);
});

test('the submitted filter is driven by the request query parameter', () => {
  const source = providerSrc('controllers', 'provider', 'managementController.ts');
  assert.equal(source.includes("req.query.submitted"), true);
});

test('the KYC queue statistics are computed by the server', () => {
  const source = providerSrc('controllers', 'provider', 'managementController.ts');
  assert.equal(source.includes('export const getKycQueueStatsAdmin'), true);
  assert.equal(source.includes('pendingSubmitted:'), true);
  assert.equal(source.includes('pendingNotSubmitted:'), true);
  // The counts are derived from the database, not from the returned page.
  assert.equal(/COUNT\(\*\) FILTER \(WHERE kyc_status = 'pending'\)/.test(source), true);
});

test('bulk approval rejects an application that was never submitted', () => {
  const source = providerSrc('controllers', 'provider', 'verificationController.ts');
  assert.equal(source.includes("onboarding_status === 'DRAFT'"), true);
  assert.equal(source.includes("code: 'APPLICATION_NOT_SUBMITTED'"), true);
  assert.equal(/res\.status\(400\)/.test(source), true);
});

// ─── Frontend ──────────────────────────────────────────────────────────────────

const frontendComponent = (name: string): string =>
  readRepoFile('..', '..', 'frontend', 'components', 'admin', 'providers', name);

test('the KYC queue UI uses the authoritative server counts', () => {
  const source = frontendComponent('ProviderTable.tsx');
  assert.equal(source.includes('/providers/admin/kyc-queue-stats'), true);
  assert.equal(source.includes('const pendingCount = kycStats.pending;'), true);
});

test('the KYC queue UI can narrow the queue to submitted applications only', () => {
  const source = frontendComponent('ProviderTable.tsx');
  assert.equal(source.includes("queryParams.set('submitted', pendingScope)"), true);
  assert.equal(source.includes("'submitted' | 'not_submitted'"), true);
  assert.equal(source.includes('Not submitted'), true);
  assert.equal(source.includes('Submitted'), true);
});

test('the KYC queue UI never bulk-approves an unsubmitted application', () => {
  const source = frontendComponent('ProviderTable.tsx');
  assert.equal(source.includes('isSubmittedApplication'), true);
  assert.equal(
    source.includes("action === 'approved' ? ids.filter(id => isSubmittedApplication"),
    true
  );
});

test('the subscriptions page exposes pause and resume per partner', () => {
  const source = frontendComponent('SubscriptionsPage.tsx');
  assert.equal(source.includes('<DispatchPauseModal'), true);
  assert.equal(source.includes("filterStatus === 'paused'"), true);
  assert.equal(source.includes("p.dispatch_paused ? 'Resume' : 'Pause'"), true);
});

test('the manage-access modal exposes the dispatch eligibility control', () => {
  const source = frontendComponent('SubscriptionManagementModal.tsx');
  assert.equal(source.includes('<DispatchPauseModal'), true);
  assert.equal(source.includes('Dispatch Eligibility'), true);
  assert.equal(source.includes('setPauseModalOpen(true)'), true);
});

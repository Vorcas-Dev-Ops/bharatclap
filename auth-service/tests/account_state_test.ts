/**
 * Account-state resolution tests (Tables A and B of the login/routing brief).
 *
 * Runs the pure state resolver that backs POST /api/users/verify-otp and
 * GET /api/users/me, so every routing case is covered without a database.
 *
 * Usage: npx ts-node tests/account_state_test.ts
 */
import assert from 'assert';
import { buildAccountState, AccountState } from '../src/services/accountStateService';

const providerRow = (overrides: Record<string, any> = {}) => ({
  status: 'active',
  kyc_status: 'pending',
  onboarding_status: 'DRAFT',
  services_completed: false,
  locations_completed: false,
  identity_completed: false,
  bank_completed: false,
  ...overrides,
});

const completedRow = (overrides: Record<string, any> = {}) => providerRow({
  services_completed: true,
  locations_completed: true,
  identity_completed: true,
  bank_completed: true,
  ...overrides,
});

const cases: Array<{ name: string; state: AccountState; expect: Partial<AccountState> }> = [
  // ── Table A: customer app ──────────────────────────────────────────────
  {
    name: 'A1 existing customer with a complete profile',
    state: buildAccountState({ role: 'customer', exists: true, userId: 'u1', name: 'Ravi Kumar', authStatus: 'active' }),
    expect: { exists: true, role: 'customer', profileComplete: true, status: 'approved', nextStep: 'approved' },
  },
  {
    name: 'A2 brand-new customer (no account yet)',
    state: buildAccountState({ role: 'customer', exists: false }),
    expect: { exists: false, role: 'customer', profileComplete: false, status: 'incomplete', nextStep: 'register' },
  },
  {
    name: 'A3 customer auto-created by verify-otp (name still empty)',
    state: buildAccountState({ role: 'customer', exists: true, userId: 'u2', name: '', authStatus: 'active' }),
    expect: { exists: true, profileComplete: false, status: 'incomplete', nextStep: 'register' },
  },
  {
    name: 'A4 blocked customer holding a stale token',
    state: buildAccountState({ role: 'customer', exists: true, userId: 'u3', name: 'Ravi', authStatus: 'blocked' }),
    expect: { status: 'blocked', nextStep: 'blocked', profileComplete: false },
  },

  // ── Table B: provider app ─────────────────────────────────────────────
  {
    name: 'B1 approved provider',
    state: buildAccountState({ role: 'provider', exists: true, userId: 'p1', name: 'Anil', providerRow: completedRow({ kyc_status: 'verified', onboarding_status: 'APPROVED' }) }),
    expect: { status: 'approved', nextStep: 'approved', profileComplete: true },
  },
  {
    name: 'B2 provider row not created yet (fresh OTP verification)',
    state: buildAccountState({ role: 'provider', exists: true, userId: 'p2', name: 'Anil', providerRow: null }),
    expect: { status: 'incomplete', nextStep: 'register', profileComplete: false },
  },
  {
    name: 'B3 onboarding mid-flight resumes at services step',
    state: buildAccountState({ role: 'provider', exists: true, userId: 'p3', name: 'Anil', providerRow: providerRow() }),
    expect: { status: 'incomplete', nextStep: 'onboarding:services', nextOnboardingStep: 'services' },
  },
  {
    name: 'B4 onboarding mid-flight resumes at the first incomplete step (identity)',
    state: buildAccountState({
      role: 'provider', exists: true, userId: 'p4', name: 'Anil',
      providerRow: providerRow({ services_completed: true, locations_completed: true }),
    }),
    expect: { status: 'incomplete', nextStep: 'onboarding:identity', nextOnboardingStep: 'identity' },
  },
  {
    name: 'B4b onboarding mid-flight resumes at bank step',
    state: buildAccountState({
      role: 'provider', exists: true, userId: 'p5', name: 'Anil',
      providerRow: providerRow({ services_completed: true, locations_completed: true, identity_completed: true }),
    }),
    expect: { nextStep: 'onboarding:bank', nextOnboardingStep: 'bank' },
  },
  {
    name: 'B5 submitted application awaits admin approval',
    state: buildAccountState({ role: 'provider', exists: true, userId: 'p6', name: 'Anil', providerRow: completedRow({ onboarding_status: 'UNDER_REVIEW', kyc_status: 'pending' }) }),
    expect: { status: 'pending', nextStep: 'pending', profileComplete: true },
  },
  {
    name: 'B6 rejected provider keeps the reason for the rejected screen',
    state: buildAccountState({
      role: 'provider', exists: true, userId: 'p7', name: 'Anil',
      providerRow: completedRow({ kyc_status: 'rejected', onboarding_status: 'ACTION_REQUIRED', kyc_rejection_reason: 'Aadhaar image is blurry' }),
    }),
    expect: { status: 'rejected', nextStep: 'rejected', rejectionReason: 'Aadhaar image is blurry' },
  },
  {
    name: 'B7a suspended provider is routed out of Home',
    state: buildAccountState({ role: 'provider', exists: true, userId: 'p8', name: 'Anil', providerRow: completedRow({ status: 'suspended', kyc_status: 'verified', onboarding_status: 'APPROVED' }) }),
    expect: { status: 'suspended', nextStep: 'suspended' },
  },
  {
    name: 'B7b blocked provider is routed out of Home',
    state: buildAccountState({ role: 'provider', exists: true, userId: 'p9', name: 'Anil', providerRow: completedRow({ status: 'blocked', kyc_status: 'verified', onboarding_status: 'APPROVED' }) }),
    expect: { status: 'blocked', nextStep: 'blocked' },
  },
  {
    name: 'B8 pending provider gets approved while the app is closed',
    state: buildAccountState({ role: 'provider', exists: true, userId: 'p10', name: 'Anil', providerRow: completedRow({ kyc_status: 'verified', onboarding_status: 'APPROVED' }) }),
    expect: { status: 'approved', nextStep: 'approved' },
  },
  {
    name: 'B9 provider record removed underneath a live session (no lifecycle data)',
    state: buildAccountState({ role: 'provider', exists: true, userId: 'p11', name: 'Anil', providerRow: undefined }),
    expect: { status: 'incomplete', nextStep: 'register' },
  },
  {
    name: 'B10 provider suspended before finishing onboarding stays on the blocked page',
    state: buildAccountState({ role: 'provider', exists: true, userId: 'p12', name: 'Anil', providerRow: providerRow({ status: 'suspended' }) }),
    expect: { status: 'suspended', nextStep: 'suspended' },
  },
];

function run() {
  console.log('================================================================');
  console.log('  BHARATCLAP: ACCOUNT STATE RESOLUTION TESTS');
  console.log('================================================================\n');

  let failures = 0;
  for (const { name, state, expect } of cases) {
    try {
      for (const [key, value] of Object.entries(expect)) {
        assert.deepStrictEqual((state as any)[key], value, `${key} expected ${JSON.stringify(value)}, got ${JSON.stringify((state as any)[key])}`);
      }
      console.log(`[PASS] ${name} -> ${state.status} / ${state.nextStep}`);
    } catch (err: any) {
      failures++;
      console.error(`[FAIL] ${name}: ${err.message}`);
      console.error(`       got ${JSON.stringify(state)}`);
    }
  }

  console.log(`\n${cases.length - failures}/${cases.length} account-state cases passed.`);
  if (failures > 0) process.exit(1);
}

run();

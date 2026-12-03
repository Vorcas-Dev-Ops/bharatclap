import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  DEFAULT_SUBSCRIPTION_ENFORCEMENT,
  SUBSCRIPTION_ENFORCEMENT,
  normalizeEnforcementState,
  passesWalletEligibility,
} from '@bharatclap/shared';

const LEAD_FEE = 100;

/** A provider whose available balance cannot cover the lead fee. */
const brokeProvider = {
  wallet_balance: '0.00',
  reserved_balance: '0.00',
  credit_limit: '0.00',
  subscription_type: 'prepaid',
  is_wallet_blocked: false,
};

const readRepoFile = (...segments: string[]): string =>
  fs.readFileSync(path.resolve(__dirname, ...segments), 'utf8');

// ── Enforcement state normalisation ───────────────────────────────────────────

test('the default enforcement state is ACTIVE so dispatch is never silently suspended', () => {
  assert.equal(DEFAULT_SUBSCRIPTION_ENFORCEMENT, SUBSCRIPTION_ENFORCEMENT.ACTIVE);
  assert.equal(normalizeEnforcementState(undefined), 'ACTIVE');
  assert.equal(normalizeEnforcementState(null), 'ACTIVE');
  assert.equal(normalizeEnforcementState(''), 'ACTIVE');
  assert.equal(normalizeEnforcementState('nonsense'), 'ACTIVE');
  assert.equal(normalizeEnforcementState(42), 'ACTIVE');
});

test('the stored enforcement state is read case-insensitively and whitespace tolerant', () => {
  assert.equal(normalizeEnforcementState('PAUSED'), 'PAUSED');
  assert.equal(normalizeEnforcementState('paused'), 'PAUSED');
  assert.equal(normalizeEnforcementState('  Paused  '), 'PAUSED');
  assert.equal(normalizeEnforcementState('active'), 'ACTIVE');
});

// ── Pause semantics ──────────────────────────────────────────────────────────

test('PAUSED keeps a provider whose balance cannot cover the lead fee in the dispatch pool', () => {
  assert.equal(passesWalletEligibility(brokeProvider, LEAD_FEE, 'PAUSED'), true);
});

test('ACTIVE drops the same provider from the dispatch pool', () => {
  assert.equal(passesWalletEligibility(brokeProvider, LEAD_FEE, 'ACTIVE'), false);
});

test('the default state behaves like ACTIVE', () => {
  assert.equal(passesWalletEligibility(brokeProvider, LEAD_FEE), false);
  assert.equal(
    passesWalletEligibility(brokeProvider, LEAD_FEE, DEFAULT_SUBSCRIPTION_ENFORCEMENT),
    false
  );
});

// ── Wallet accounting rules that must not drift while paused ─────────────────

test('the available balance is wallet_balance minus reserved_balance plus credit_limit', () => {
  const provider = {
    wallet_balance: '500.00',
    reserved_balance: '200.00',
    credit_limit: '0.00',
    subscription_type: 'prepaid',
    is_wallet_blocked: false,
  };
  // 500 - 200 = 300 >= 100
  assert.equal(passesWalletEligibility(provider, LEAD_FEE, 'ACTIVE'), true);
  // 300 < 350
  assert.equal(passesWalletEligibility(provider, 350, 'ACTIVE'), false);
  // paused ignores the balance entirely
  assert.equal(passesWalletEligibility(provider, 350, 'PAUSED'), true);
});

test('a credit limit raises the available balance under ACTIVE', () => {
  const provider = {
    wallet_balance: '50.00',
    reserved_balance: '0.00',
    credit_limit: '100.00',
    subscription_type: 'prepaid',
    is_wallet_blocked: false,
  };
  assert.equal(passesWalletEligibility(provider, LEAD_FEE, 'ACTIVE'), true);
});

test('free_access providers are exempt from the balance gate under ACTIVE', () => {
  const freeProvider = { ...brokeProvider, subscription_type: 'free_access' };
  assert.equal(passesWalletEligibility(freeProvider, LEAD_FEE, 'ACTIVE'), true);
  assert.equal(passesWalletEligibility(freeProvider, LEAD_FEE, 'PAUSED'), true);
});

test('an account-level freeze still disqualifies a provider in both states', () => {
  const frozen = { ...brokeProvider, is_wallet_blocked: true };
  assert.equal(passesWalletEligibility(frozen, LEAD_FEE, 'ACTIVE'), false);
  assert.equal(passesWalletEligibility(frozen, LEAD_FEE, 'PAUSED'), false);
  // free_access never exempts a wallet-blocked provider
  const frozenFree = { ...frozen, subscription_type: 'free_access' };
  assert.equal(passesWalletEligibility(frozenFree, LEAD_FEE, 'ACTIVE'), false);
  assert.equal(passesWalletEligibility(frozenFree, LEAD_FEE, 'PAUSED'), false);
});

test('missing numeric columns are treated as zero rather than NaN', () => {
  const empty = { subscription_type: 'prepaid', is_wallet_blocked: false };
  assert.equal(passesWalletEligibility(empty, LEAD_FEE, 'ACTIVE'), false);
  assert.equal(passesWalletEligibility(empty, LEAD_FEE, 'PAUSED'), true);
  assert.equal(passesWalletEligibility(empty, 0, 'ACTIVE'), true);
});

// ── Structural guarantees ────────────────────────────────────────────────────

test('every wallet gate in the dispatch controller goes through the shared policy module', () => {
  const source = readRepoFile('..', 'src', 'controllers', 'dispatchController.ts');
  const callSites = source.match(/passesWalletEligibility\(/g) || [];
  // Tier 1 + Tier 2 of dispatchToProviders (P2) and dispatchBatchToProviders (P1).
  assert.equal(callSites.length, 4);
  // No inline balance comparison may survive next to the shared gate.
  assert.equal(/wallet_balance/.test(source), false);
  assert.equal(/reserved_balance/.test(source), false);
});

test('the dispatch controller resolves the enforcement state once per dispatch request', () => {
  const source = readRepoFile('..', 'src', 'controllers', 'dispatchController.ts');
  const reads = source.match(/getSubscriptionEnforcementState\(\)/g) || [];
  // One per dispatch path, not one per tier.
  assert.equal(reads.length, 2);
  // The enforcement state is always threaded into the gate.
  const gateCalls = source.match(/passesWalletEligibility\([^)]*enforcementState/g) || [];
  assert.equal(gateCalls.length, 4);
});

test('the shared policy module is pure and performs no wallet accounting', () => {
  const source = readRepoFile('..', '..', 'shared', 'src', 'utils', 'dispatchPolicy.ts');
  assert.equal(/\bUPDATE\b/i.test(source), false);
  assert.equal(/\bINSERT\b/i.test(source), false);
  assert.equal(/\bDELETE\b/i.test(source), false);
  assert.equal(/walletLedgerService|WalletRepository/.test(source), false);
});

test('pausing enforcement does not touch the wallet, hold or lead-fee recovery code', () => {
  const source = readRepoFile(
    '..',
    'src',
    'controllers',
    'provider',
    'dispatchSettingsController.ts'
  );
  // The pause endpoint only writes the dispatch-settings row and its audit log.
  assert.equal(/wallet_balance/.test(source), false);
  assert.equal(/reserved_balance/.test(source), false);
  assert.equal(/lead_fee/.test(source), false);
  assert.equal(/WalletRepository|walletLedgerService/.test(source), false);
  // It must still write an audit row for the change.
  assert.equal(/dispatch_settings_audit_logs/.test(source), true);
});

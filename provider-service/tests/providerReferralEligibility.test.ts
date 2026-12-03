import assert from 'node:assert/strict';
import test from 'node:test';
import { getReferralRewardBlockReason } from '../src/services/providerReferralEligibility';

const referral = {
  id: 'referral-1',
  referrer_id: 'referrer-profile-1',
  referred_id: 'referred-profile-1',
  status: 'waiting_first_job',
  reward_amount: '250.00',
  currency: 'INR',
};

const provider = {
  id: 'referred-profile-1',
  user_id: 'referred-user-1',
  kyc_status: 'verified',
  deleted_at: null,
};

const booking = {
  id: 'booking-1',
  provider_id: 'referred-user-1',
  status: 'completed',
  deleted_at: null,
};

test('a verified provider with an assigned completed booking and stored reward is eligible', () => {
  assert.equal(getReferralRewardBlockReason({ referral, provider, booking }), null);
  assert.equal(
    getReferralRewardBlockReason({ referral, provider, booking: { ...booking, status: 'service_completed' } }),
    null
  );
});

test('a booking for another or unassigned provider cannot trigger a reward', () => {
  assert.match(
    getReferralRewardBlockReason({
      referral,
      provider,
      booking: { ...booking, provider_id: 'another-user' },
    }) || '',
    /not assigned/
  );
  assert.match(
    getReferralRewardBlockReason({ referral, provider, booking: { ...booking, provider_id: null } }) || '',
    /not assigned/
  );
});

test('in-progress and deleted bookings cannot trigger a reward', () => {
  assert.match(
    getReferralRewardBlockReason({ referral, provider, booking: { ...booking, status: 'in_progress' } }) || '',
    /completed booking/
  );
  assert.match(
    getReferralRewardBlockReason({ referral, provider, booking: { ...booking, deleted_at: new Date() } }) || '',
    /not found/
  );
});

test('pending KYC, deleted providers and mismatched referral identities are rejected', () => {
  assert.match(
    getReferralRewardBlockReason({ referral, provider: { ...provider, kyc_status: 'pending' }, booking }) || '',
    /KYC/
  );
  assert.match(
    getReferralRewardBlockReason({ referral, provider: { ...provider, deleted_at: new Date() }, booking }) || '',
    /not found/
  );
  assert.match(
    getReferralRewardBlockReason({ referral, provider: { ...provider, id: 'other-profile' }, booking }) || '',
    /does not belong/
  );
});

test('missing, zero, negative and non-finite stored rewards fail closed', () => {
  for (const reward_amount of [undefined, null, '', 0, -1, 'not-a-number']) {
    assert.match(
      getReferralRewardBlockReason({ referral: { ...referral, reward_amount }, provider, booking }) || '',
      /stored reward/
    );
  }
});

test('rewarded, rejected and expired referrals cannot be paid again', () => {
  for (const status of ['rewarded', 'rejected', 'expired']) {
    assert.ok(getReferralRewardBlockReason({ referral: { ...referral, status }, provider, booking }));
  }
});

test('unsupported currencies and missing bookings fail closed', () => {
  assert.match(
    getReferralRewardBlockReason({ referral: { ...referral, currency: 'USD' }, provider, booking }) || '',
    /currency/
  );
  assert.match(getReferralRewardBlockReason({ referral, provider, booking: null }) || '', /not found/);
});

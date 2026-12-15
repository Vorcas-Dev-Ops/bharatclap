import { COMPLETED_BOOKING_STATUSES } from '@bharatclap/shared';

export interface ReferralRewardReferral {
  id: string;
  referrer_id: string;
  referred_id: string;
  status: string;
  reward_amount: unknown;
  currency?: string | null;
}

export interface ReferralRewardProvider {
  id: string;
  user_id: string;
  kyc_status: string;
  deleted_at?: Date | string | null;
}

export interface ReferralRewardBooking {
  id: string;
  provider_id?: string | null;
  status: string;
  deleted_at?: Date | string | null;
}

// ponytail: the completed pair is the shared booking vocabulary; this is the
// Set form the `.has` lookups below need.
const COMPLETED_STATUSES = new Set<string>(COMPLETED_BOOKING_STATUSES);

/** Returns the first reason a provider referral reward is not eligible. */
export function getReferralRewardBlockReason(input: {
  referral?: ReferralRewardReferral | null;
  provider?: ReferralRewardProvider | null;
  booking?: ReferralRewardBooking | null;
}): string | null {
  const { referral, provider, booking } = input;

  if (!referral) return 'No referral record found for provider';
  if (referral.status === 'rewarded') return 'Referral reward already processed previously';
  if (['rejected', 'expired'].includes(referral.status)) {
    return `Referral in ineligible state: ${referral.status}`;
  }
  if (!provider || provider.deleted_at) return 'Provider not found';
  if (provider.id !== referral.referred_id) return 'Referral does not belong to this provider';
  if (provider.kyc_status !== 'verified') return 'Referred provider KYC is pending';
  if (!booking || booking.deleted_at) return 'Completed booking not found';
  if (!booking.provider_id || String(booking.provider_id) !== String(provider.user_id)) {
    return 'Booking is not assigned to this provider';
  }
  if (!COMPLETED_STATUSES.has(booking.status)) {
    return 'Referral reward requires a completed booking';
  }

  const rewardAmount = Number(referral.reward_amount);
  if (!Number.isFinite(rewardAmount) || rewardAmount <= 0) {
    return 'Referral has no valid stored reward amount';
  }
  if (String(referral.currency || 'INR').toUpperCase() !== 'INR') {
    return 'Referral reward currency is not supported';
  }

  return null;
}

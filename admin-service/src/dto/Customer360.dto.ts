export interface Customer360DTO {
  _id: string;
  user_code: string;
  name: string | null;
  /** Masked for admin console display — plaintext never emitted */
  phone: string | null;
  /** Masked for admin console display — plaintext never emitted */
  email: string | null;
  status: string | null;
  role: string | null;
  createdAt: string | null;
  avatar: string | null;
  stats: {
    totalBookings: number;
    completedBookings: number;
    cancelledBookings: number;
    totalSpent: number | null;
    walletBalance: number | null;
    membershipTier: string | null;
    avgRatingGiven: number | null;
  };
  /** Null when no authoritative membership source exists */
  membership: {
    tier: string;
    active: boolean;
    expiresAt: string;
    totalSavings: number;
  } | null;
  /** Null when no authoritative referral source exists */
  referral: {
    code: string;
    referredCount: number | null;
    totalEarnings: number | null;
  } | null;
  addresses: any[];
  bookings: any[];
  payments: any[];
  refunds: any[];
  complaints: any[];
  /** Which sections came from a live upstream vs. have no available source */
  sources: {
    user: boolean;
    bookings: boolean;
    payments: boolean;
    refunds: boolean;
    wallet: boolean;
    membership: boolean;
    referrals: boolean;
  };
}

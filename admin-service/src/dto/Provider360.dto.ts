export interface Provider360DTO {
  _id: string;
  provider_code: string;
  name: string | null;
  /** Masked for admin console display — plaintext never emitted */
  phone: string | null;
  /** Masked for admin console display — plaintext never emitted */
  email: string | null;
  status: string | null;
  kycStatus: string | null;
  serviceCategory: string | null;
  experienceYears: number | null;
  rating: number | null;
  totalJobsCompleted: number;
  location: {
    latitude: number | null;
    longitude: number | null;
    addressName: string | null;
  };
  /** Null when no authoritative wallet source is available */
  wallet: {
    balance: number | null;
    pendingSettlements: number | null;
    codCollectedToday: number | null;
  } | null;
  bookings: any[];
  payouts: any[];
  reviews: any[];
  /** Null when no authoritative lead-package source is available */
  leadPackages: any[] | null;
  /** Null when no authoritative performance source is available */
  performance: {
    acceptanceRate: string | null;
    responseRate: string | null;
    completionRate: string | null;
    onTimeArrival: string | null;
  } | null;
  /** Which sections came from a live upstream vs. have no available source */
  sources: {
    provider: boolean;
    bookings: boolean;
    wallet: boolean;
    payouts: boolean;
    reviews: boolean;
    leadPackages: boolean;
    performance: boolean;
  };
}

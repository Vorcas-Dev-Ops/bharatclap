export interface Booking {
  id: string;
  customer: string;
  provider: string;
  service: string;
  date: string;
  amount: string;
  status: 'Confirmed' | 'Pending' | 'Completed' | 'Cancelled';
}

export interface ProviderDocument {
  doc_type: string;
  file_url: string;
  uploaded_at: string;
}

export interface ProviderService {
  _id: string;
  provider_id: string | { _id: string; user_id: { name: string; email: string } };
  location_ids: string[];
  experience: number;
  price: number;
  discount: number;
  final_price: number;
  subservice_ids: { _id: string; subservice_name: string }[];
  documents: ProviderDocument[];
  is_featured: boolean;
  is_available: boolean;
  is_active: boolean;
  isDeleted: boolean;
  createdAt: string;
  updatedAt: string;
}


export interface Provider {
  _id: string;
  provider_code?: string;
  user_id: {
    _id: string;
    name: string;
    email: string;
    phone: string;
    profile_image?: string;
    status: string;
  };
  availability_status: 'available' | 'busy' | 'offline';
  isBusy?: boolean;
  kyc_status: 'pending' | 'verified' | 'rejected';
  kyc_rejection_reason?: string;
  is_verified: boolean;
  completed_jobs?: number;
  total_jobs?: number;
  overall_rating?: number;
  aadhar_last4?: string;
  bank_details?: {
    account_holder_name: string;
    account_number_last4: string;
    ifsc_code: string;
    bank_name: string;
    branch: string;
  };
  verification_docs?: {
    id_proof_url?: string;
    selfie_url?: string;
    aadhaar_front_url?: string;
    aadhaar_back_url?: string;
  };
  services?: ProviderService[]; 
  walletBalance?: number;
  walletStatus?: 'active' | 'frozen_manual' | 'frozen_auto' | 'pending_approval' | 'suspended';
  freezeDetails?: {
    frozenAt?: string | Date;
    frozenBy?: string;
    freezeReason?: string;
    freezeRemarks?: string;
    freezeType?: 'manual' | 'auto';
  };
  subscriptionType?: 'wallet_based' | 'free_trial';
  accessMode?: 'standard' | 'premium' | 'sponsored';
  subscriptionStatus?: 'active' | 'expiring' | 'grace_period' | 'expired' | 'suspended';
  /** Dispatch eligibility is paused for this partner (new offers stop). */
  dispatch_paused?: boolean;
  dispatch_paused_at?: string | null;
  dispatch_paused_reason?: string | null;
  isFreeAccessEnabled?: boolean;
  freeAccessStartDate?: string | Date;
  freeAccessEndDate?: string | Date;
  gracePeriodEndDate?: string | Date;
  freeAccessReason?: string;
  freeAccessAssignedBy?: string;
  isDeleted: boolean;
  createdAt: string;
  updatedAt: string;
}



export interface VerificationAction {
  id: string;
  action_type: 'approved' | 'rejected' | 'requested_docs';
  status: string;
  details?: {
    reasons?: string[];
    custom_message?: string;
    requested_docs?: string[];
  };
  created_at: string;
  performed_by?: { name: string; email?: string } | null;
}

export interface User {
  id: string | number;
  name: string;
  email: string;
  phone: string;
  password?: string;
  status: 'active' | 'blocked';
  isDeleted: boolean;
  lastLogin?: string;
  isEmailVerified: boolean;
  isPhoneVerified: boolean;
  gender?: string;
  role?: 'admin' | 'customer' | 'provider';
  avatar?: string;
  joinedDate: string;
  createdAt: string;
  updatedAt: string;
  lastActive?: string;
  bookings?: number;
  spent?: string;
}

export interface ILocation {
  _id: string;
  name: string;
  type: string;
  parent_id?: string | ILocation | null;
  pincode?: string;
  state?: string;
  country?: string;
  coordinates: {
    type: 'Point';
    coordinates: [number, number];
  };
  status: 'active' | 'inactive';
  isDeleted: boolean;
  createdAt: string;
}

export interface IOffer {
  _id: string;
  code: string;
  coupon_id?: string;
  provider_service_id?: string;
  discount_type: 'flat' | 'percentage';
  discount_value: number;
  max_discount?: number;
  usage_limit?: number;
  per_user_limit?: number;
  applicable_on: 'all' | 'service' | 'provider';
  min_amount: number;
  expiry_date: string;
  status: 'active' | 'inactive';

  createdAt: string;
  updatedAt: string;
}

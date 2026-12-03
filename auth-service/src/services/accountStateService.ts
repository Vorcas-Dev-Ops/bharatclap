import { getDb } from '../config/db';

export type AccountPortal = 'customer' | 'provider';

/**
 * Lifecycle of the account for the portal that asked for it. Providers use the
 * full lifecycle; customers only ever get 'active' or 'blocked'.
 */
export type AccountStatus =
  | 'incomplete'
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'suspended'
  | 'blocked';

export interface AccountState {
  userId: string | null;
  exists: boolean;
  role: AccountPortal;
  profileComplete: boolean;
  status: AccountStatus;
  /** What the client should show next: register | onboarding:<step> | pending | approved | rejected | suspended | blocked */
  nextStep: string;
  /** Provider onboarding step to resume at (services | locations | identity | bank) */
  nextOnboardingStep?: string;
  rejectionReason?: string;
}

const ONBOARDING_STEPS = ['services', 'locations', 'identity', 'bank'] as const;

/**
 * Pure state resolution: this is the single place where the backend decides
 * which screen an account maps to. The apps only render the result.
 */
export function buildAccountState(input: {
  role: AccountPortal;
  exists: boolean;
  userId?: string | null;
  name?: string | null;
  authStatus?: string | null;
  providerRow?: {
    status?: string | null;
    deleted_at?: string | null;
    kyc_status?: string | null;
    onboarding_status?: string | null;
    services_completed?: boolean;
    locations_completed?: boolean;
    identity_completed?: boolean;
    bank_completed?: boolean;
    kyc_rejection_reason?: string | null;
  } | null;
}): AccountState {
  const { role, exists, userId = null, name, authStatus, providerRow } = input;

  if (authStatus === 'blocked') {
    return { userId, exists, role, profileComplete: false, status: 'blocked', nextStep: 'blocked' };
  }

  if (!exists) {
    return { userId, exists, role, profileComplete: false, status: 'incomplete', nextStep: 'register' };
  }

  if (role === 'customer') {
    const profileComplete = Boolean(name && String(name).trim().length > 0);
    return {
      userId,
      exists,
      role,
      profileComplete,
      status: profileComplete ? 'approved' : 'incomplete',
      nextStep: profileComplete ? 'approved' : 'register',
    };
  }

  const row = providerRow || {};
  const missingStep = ONBOARDING_STEPS.find((step) => row[`${step}_completed`] !== true);
  const registrationComplete = missingStep === undefined;

  // Auth row exists but there is no provider record: onboarding has never been
  // started (or the record was removed), so the client restarts at registration.
  if (providerRow === null || providerRow === undefined) {
    return { userId, exists, role, profileComplete: false, status: 'incomplete', nextStep: 'register' };
  }

  let status: AccountStatus;
  if (row.deleted_at) status = 'blocked';
  else if (row.status === 'suspended') status = 'suspended';
  else if (row.status === 'blocked') status = 'blocked';
  else if (row.kyc_status === 'verified' || row.onboarding_status === 'APPROVED') status = 'approved';
  else if (row.kyc_status === 'rejected' || row.onboarding_status === 'REJECTED') status = 'rejected';
  else if (registrationComplete && (row.onboarding_status === 'UNDER_REVIEW' || row.kyc_status === 'pending')) status = 'pending';
  else status = 'incomplete';

  const state: AccountState = {
    userId,
    exists,
    role,
    profileComplete: status === 'approved' || status === 'pending',
    status,
    nextStep: status,
  };

  if (status === 'incomplete') {
    state.nextStep = `onboarding:${missingStep || 'services'}`;
    state.nextOnboardingStep = missingStep || 'services';
  } else if (state.profileComplete) {
    state.nextStep = status === 'pending' ? 'pending' : 'approved';
  } else if (status === 'rejected') {
    state.nextStep = 'rejected';
  }

  if (status === 'rejected' && row.kyc_rejection_reason) {
    state.rejectionReason = String(row.kyc_rejection_reason);
  }

  return state;
}

/**
 * Providers own exactly one auth.users row (global mobile uniqueness), so a
 * phone can never be a customer and a provider at the same time. When the
 * session belongs to the other portal we throw so both apps can show the real
 * backend message instead of a generic one.
 */
export class AccountPortalError extends Error {
  status: number;

  constructor(role: string) {
    super(
      role === 'provider'
        ? 'This phone number is registered as a service provider. Please use the BharatClap Partner app to sign in.'
        : 'This phone number is registered as a customer account. Please use the BharatClap customer app to sign in. To become a partner, contact support.'
    );
    this.status = 403;
  }
}

/**
 * Account state for an already authenticated user (GET /api/users/me).
 */
export const resolveAccountState = async (userId: string, portal?: AccountPortal): Promise<AccountState> => {
  const db = getDb();
  const res = await db.query(
    `SELECT id, name, role, status
     FROM auth.users
     WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1) AND deleted_at IS NULL
     LIMIT 1`,
    [userId]
  );
  const user = res.rows[0];

  if (!user) {
    // Session is valid but the account is gone (deleted/deactivated).
    const state = buildAccountState({ role: portal || 'customer', exists: false, userId });
    state.status = 'blocked';
    state.nextStep = 'blocked';
    return state;
  }

  const role: AccountPortal = user.role === 'provider' ? 'provider' : 'customer';
  if (portal && portal !== role) throw new AccountPortalError(role);

  return buildAccountState({
    role,
    exists: true,
    userId: String(user.id),
    name: user.name,
    authStatus: user.status,
    providerRow: role === 'provider' ? await fetchProviderRow(db, String(user.id)) : null,
  });
};

/**
 * Account state right after OTP verification (POST /api/users/verify-otp),
 * where the session may not exist yet for first-time providers.
 */
export const resolveAccountStateByIdentifier = async (
  user: any,
  portal: AccountPortal
): Promise<AccountState> => {
  if (!user) {
    return buildAccountState({ role: portal, exists: false });
  }
  return resolveAccountState(String(user.id), portal);
};

async function fetchProviderRow(db: any, userId: string): Promise<any> {
  try {
    // One round-trip: lifecycle + the same onboarding evidence the provider
    // service uses to compute its registration flags.
    const res = await db.query(
      `SELECT p.status, p.deleted_at, p.kyc_status, p.onboarding_status, p.is_verified, p.kyc_rejection_reason,
              p.service_locations, p.verification_docs, p.aadhaar_last4, p.onboarding_draft,
              b.account_holder_name, b.ifsc_code,
              EXISTS (
                SELECT 1 FROM provider.provider_services ps
                 WHERE ps.provider_id = p.id
                   AND (ps.is_active IS NULL OR ps.is_active = TRUE)
              ) AS services_completed
       FROM provider.providers p
       -- The bank details live in their own table; provider.providers has no
       -- bank_details column, so selecting it here failed the whole query and
       -- left the account state without any provider evidence.
       LEFT JOIN provider.provider_bank_details b ON b.provider_id = p.id
       WHERE p.user_id = $1::uuid
         -- A soft-deleted profile is still the only profile this user may ever
         -- have: the row keeps owning ux_provider_user. Hiding it here made
         -- the login answer "no provider, start onboarding" for a partner whose
         -- profile an admin had deleted, which then failed on the next call.
         -- A live row wins if a user somehow has both.
       ORDER BY (p.deleted_at IS NULL) DESC, p.created_at DESC
       LIMIT 1`,
      [userId]
    );
    const row = res.rows[0];
    if (!row) {
      // No provider row at all: the partner has verified OTP but never started
      // onboarding, so the client shows the registration/onboarding start.
      return null;
    }

    const draft = row.onboarding_draft || {};
    const docs = row.verification_docs || {};
    const bank = { account_holder_name: row.account_holder_name, ifsc_code: row.ifsc_code };

    return {
      status: row.status,
      deleted_at: row.deleted_at,
      kyc_status: row.kyc_status,
      onboarding_status: row.onboarding_status,
      kyc_rejection_reason: row.kyc_rejection_reason,
      services_completed: row.services_completed === true,
      locations_completed: Boolean(Array.isArray(row.service_locations) && row.service_locations.length > 0),
      identity_completed: Boolean(
        row.kyc_status === 'verified' || row.is_verified ||
        draft.has_pan || draft.has_aadhaar || row.aadhaar_last4 ||
        docs.id_proof_url || docs.aadhaar_front_url
      ),
      bank_completed: Boolean(bank.account_holder_name || bank.ifsc_code),
    };
  } catch (error: any) {
    // Never let provider-state enrichment break the auth response.
    console.error('[ACCOUNT STATE] provider lookup failed:', error?.message);
    return null;
  }
}

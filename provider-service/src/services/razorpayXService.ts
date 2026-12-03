import axios from 'axios';
import http from 'http';
import https from 'https';
import { Money } from '@bharatclap/shared';

function getRzpAuth() {
  const keyId = process.env.RAZORPAY_KEY_ID || process.env.RAZORPAY_ID || 'rzp_test_mock_key';
  const keySecret = process.env.RAZORPAY_KEY_SECRET || process.env.RAZORPAY_SECRET || 'mock_secret_key';
  return {
    username: keyId,
    password: keySecret,
    isMock: keyId.startsWith('rzp_test_mock'),
    /** RazorpayX issues a different account number per mode. */
    isTest: keyId.startsWith('rzp_test'),
  };
}

/**
 * A missing setting is not a gateway error: it must never be retried, and it
 * must never be papered over with a made-up account number.
 */
export class RazorpayXConfigError extends Error {
  readonly code = 'CONFIG_ERROR';
  constructor(message: string) {
    super(message);
    this.name = 'RazorpayXConfigError';
  }
}

/** Reads an env var; an unset value and a `<placeholder>` are both "missing". */
function readEnv(...names: string[]): string {
  for (const name of names) {
    const value = String(process.env[name] || '').trim();
    if (value && !value.startsWith('<')) return value;
  }
  return '';
}

/**
 * The RazorpayX account the money is deducted from.
 *
 * RazorpayX uses a DIFFERENT account number in test mode and in live mode, and
 * for a Current Account it is the Current Account number — not the
 * beneficiary's bank account. There is no safe default here: a wrong number is
 * rejected upstream, but a hardcoded placeholder would quietly pay out of the
 * wrong account if it ever matched something. So this fails closed instead.
 *
 * Payouts and account validations can resolve to different accounts (a
 * validation may need a RazorpayX Lite customer identifier while a payout
 * deducts from the Current Account), so each kind has its own variable and
 * falls back to the shared one.
 */
function resolveAccountNumber(kind: 'PAYOUT' | 'VALIDATION'): string {
  const { isTest } = getRzpAuth();
  const candidates = isTest
    ? [
        `RAZORPAYX_${kind}_ACCOUNT_NUMBER_TEST`,
        `RAZORPAYX_${kind}_ACCOUNT_NUMBER`,
        'RAZORPAYX_ACCOUNT_NUMBER_TEST',
        'RAZORPAYX_ACCOUNT_NUMBER',
      ]
    : [`RAZORPAYX_${kind}_ACCOUNT_NUMBER`, 'RAZORPAYX_ACCOUNT_NUMBER'];

  const accountNumber = readEnv(...candidates);
  if (!accountNumber) {
    throw new RazorpayXConfigError(
      `RazorpayX ${kind.toLowerCase()} account_number is not configured — set ${candidates[0]} ` +
      `(or RAZORPAYX_ACCOUNT_NUMBER) to the account number from the RazorpayX dashboard`
    );
  }
  return accountNumber;
}

/**
 * True when a RazorpayX account number is configured for the given kind.
 *
 * Jobs that spend money (a penny-drop) or burn a retry must check this first:
 * without it they would keep trying against a missing setting and eventually
 * blame the partner for a platform misconfiguration.
 */
export function isRazorpayXConfigured(kind: 'PAYOUT' | 'VALIDATION' = 'VALIDATION'): boolean {
  try {
    resolveAccountNumber(kind);
    return true;
  } catch {
    return false;
  }
}

/** RazorpayX payout modes are case-sensitive. */
const PAYOUT_MODES = ['NEFT', 'RTGS', 'IMPS'] as const;

function getPayoutMode(): string {
  const mode = (readEnv('RAZORPAY_PAYOUT_MODE') || 'NEFT').toUpperCase();
  if (!(PAYOUT_MODES as readonly string[]).includes(mode)) {
    throw new RazorpayXConfigError(
      `RAZORPAY_PAYOUT_MODE "${mode}" is not one of ${PAYOUT_MODES.join(', ')}`
    );
  }
  return mode;
}

/** Payout purpose classification (default RazorpayX classifications only). */
function getPayoutPurpose(): string {
  return readEnv('RAZORPAY_PAYOUT_PURPOSE') || 'payout';
}

/**
 * true  → the payout is queued when the account balance is too low.
 * false → the payout fails instead. Unset keeps the previous behaviour (fail).
 */
function getQueueIfLowBalance(): boolean {
  return readEnv('RAZORPAY_PAYOUT_QUEUE_IF_LOW_BALANCE').toLowerCase() === 'true';
}

/** Contact classification (vendor | customer | employee | self). */
function getContactType(): string {
  return readEnv('RAZORPAY_CONTACT_TYPE') || 'vendor';
}

/** RazorpayX accepts only a-z, A-Z, 0-9 and space in a payout narration. */
export const NARRATION_MAX_LENGTH = 30;

export function sanitizeNarration(raw: string): string {
  return String(raw || '')
    .replace(/[^A-Za-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, NARRATION_MAX_LENGTH);
}

/**
 * Narration for a settlement payout. The booking reference comes FIRST:
 * banks truncate the narration, and RazorpayX asks for the important text to be
 * in the first 9 characters, so the reference has to survive the cut.
 */
export function buildSettlementNarration(reference: string): string {
  // The reference is compacted (no separators): banks truncate the narration,
  // so the booking id has to survive in the first characters.
  const ref = String(reference || '')
    .replace(/[^A-Za-z0-9]/g, '')
    .slice(0, NARRATION_MAX_LENGTH);
  const brand = sanitizeNarration(readEnv('RAZORPAY_PAYOUT_NARRATION_BRAND') || 'BharatClap');
  if (!ref) return brand;
  return sanitizeNarration(`${ref} ${brand}`);
}

/**
 * The `reference_id` we send with a payout, normalised the same way the
 * client does.
 *
 * The value that is persisted has to match byte for byte what the gateway
 * stored, otherwise a lookup for a timed-out payout finds nothing and the
 * transfer can never be resolved.
 */
export function normalizePayoutReference(raw: string | null | undefined): string {
  return String(raw || '')
    .replace(/[^A-Za-z0-9 _-]/g, '')
    .trim()
    .slice(0, 40);
}

/**
 * RazorpayX tells us when a partner or beneficiary bank is down. A payout
 * started inside a downtime window fails, so the batch processor holds those
 * settlements until the downtime is resolved.
 */
let payoutDowntime: { active: boolean; reason: string | null; since: Date | null } = {
  active: false,
  reason: null,
  since: null,
};

export function getPayoutDowntime(): { active: boolean; reason: string | null; since: Date | null } {
  return { ...payoutDowntime };
}

export function setPayoutDowntime(active: boolean, reason?: string | null): void {
  payoutDowntime = {
    active,
    reason: active ? reason || 'RazorpayX reported a payout downtime' : null,
    since: active ? payoutDowntime.since || new Date() : null,
  };
}

if (!process.env.RAZORPAY_KEY_ID && process.env.NODE_ENV === 'production') {
  throw new Error('[RazorpayX] RAZORPAY_KEY_ID missing in production — refusing to boot on mock keys');
}

const keepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 50 });
const keepAliveHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 50 });

function getClient() {
  const auth = getRzpAuth();
  return axios.create({
    baseURL: 'https://api.razorpay.com/v1',
    auth: { username: auth.username, password: auth.password },
    timeout: 10000,
    httpAgent: keepAliveAgent,
    httpsAgent: keepAliveHttpsAgent,
  });
}

export interface RazorpayContactResponse {
  id: string;
  name: string;
  email?: string;
  contact?: string;
  type: string;
  status: string;
}

export interface RazorpayFundAccountResponse {
  id: string;
  contact_id: string;
  account_type: string;
  bank_account?: {
    name: string;
    ifsc: string;
    account_number: string;
  };
}

export interface RazorpayPayoutResponse {
  id: string;
  entity: string;
  fund_account_id: string;
  amount: number;
  currency: string;
  notes?: Record<string, any>;
  fees?: number;
  tax?: number;
  status: 'queued' | 'pending' | 'processing' | 'processed' | 'cancelled' | 'reversed' | 'rejected';
  utr?: string;
  mode?: string;
  purpose?: string;
  failure_reason?: string;
  created_at?: number;
}

/**
 * Gateway error codes that mean the BENEFICIARY BANK ACCOUNT is the problem.
 *
 * Only these may flip `provider.provider_bank_details.status` to 'rejected'.
 * Everything else - a wrong platform account number, an invalid mode, an
 * over-length narration - is our own configuration, and the partner's bank
 * details are perfectly fine.
 */
export const RAZORPAYX_BANK_FAILURE_CODES = [
  'INVALID_ACCOUNT',
  'INVALID_IFSC',
  'ACCOUNT_CLOSED',
  'ACCOUNT_BLOCKED',
  'BENEFICIARY_NAME_MISMATCH',
] as const;

/**
 * How a payout failure is classified.
 *  - `bank`      the partner's bank account is what the gateway objected to
 *  - `config`    OUR configuration is wrong (account number, mode, purpose, narration)
 *  - `permanent` the gateway refused for a reason that is neither of the two
 *  - `transient` the same request may succeed later
 */
export type PayoutFailureClass = 'bank' | 'config' | 'permanent' | 'transient';

export interface PayoutFailureClassification {
  isRetryable: boolean;
  failureReason: string;
  failureClass: PayoutFailureClass;
  /**
   * True only for bank-specific codes. A configuration error must never
   * reject the partner's bank details.
   */
  bankFailure: boolean;
}

/**
 * Normalises a gateway code or description so that "invalid account" and
 * "INVALID_ACCOUNT" are the same signal.
 */
const normalizeFailureText = (value: string): string =>
  value.toUpperCase().replace(/[^A-Z0-9]+/g, '_');

/**
 * Classifies a payout failure into retryable vs non-retryable, and - just as
 * importantly - into "the partner's bank is wrong" vs "our configuration is
 * wrong". The second distinction decides whether the partner's bank details
 * may be marked 'rejected'.
 */
export function classifyFailure(
  errorCode?: string,
  errorDesc?: string,
  statusCode?: number
): PayoutFailureClassification {
  const code = (errorCode || '').toUpperCase();
  const desc = errorDesc || 'Payout processing failed';
  const haystack = normalizeFailureText(`${code} ${desc}`);

  // 1. The partner's bank account is the problem. This is the only case in
  //    which the bank row may be rejected.
  if (RAZORPAYX_BANK_FAILURE_CODES.some(c => haystack.includes(c))) {
    return {
      isRetryable: false,
      failureReason: `Non-retryable Payout Failure (bank): ${desc} (code: ${code || 'PERMANENT_REJECT'})`,
      failureClass: 'bank',
      bankFailure: true,
    };
  }

  // 2. Our own configuration. RazorpayX answers a wrong account_number,
  //    mode, purpose or narration with 400 BAD_REQUEST_ERROR. The partner's
  //    bank data is fine and must not be rejected because of it.
  if (haystack.includes('CONFIG_ERROR') || haystack.includes('BAD_REQUEST_ERROR')) {
    return {
      isRetryable: false,
      failureReason: `Non-retryable Payout Failure (platform configuration): ${desc} (code: ${code || 'PERMANENT_REJECT'})`,
      failureClass: 'config',
      bankFailure: false,
    };
  }

  // 3. A refusal that is neither our configuration nor the partner's bank.
  if (haystack.includes('COMPLIANCE_HOLD') || haystack.includes('REJECTED')) {
    return {
      isRetryable: false,
      failureReason: `Non-retryable Payout Failure: ${desc} (code: ${code || 'PERMANENT_REJECT'})`,
      failureClass: 'permanent',
      bankFailure: false,
    };
  }

  // 4. Gateway timeouts and 5xx errors are retryable.
  if (statusCode && statusCode >= 500) {
    return {
      isRetryable: true,
      failureReason: `Retryable Gateway Error (${statusCode}): ${desc}`,
      failureClass: 'transient',
      bankFailure: false,
    };
  }

  return {
    isRetryable: true,
    failureReason: `Retryable Payout Failure: ${desc} (code: ${code || 'TEMPORARY_FAILURE'})`,
    failureClass: 'transient',
    bankFailure: false,
  };
}

export const razorpayXService = {
  /** True when running on placeholder keys — callers must not hit the live API. */
  isMockMode(): boolean {
    return getRzpAuth().isMock;
  },

  /**
   * Create RazorpayX Contact for Provider
   */
  async createContact(provider: any): Promise<RazorpayContactResponse> {
    const auth = getRzpAuth();
    if (auth.isMock) {
      return {
        id: `cont_${provider._id.toString().slice(-8)}_${Date.now()}`,
        name: provider.bankDetails?.accountHolderName || provider.name || 'BharatClap Provider',
        type: 'vendor',
        status: 'active',
      };
    }

    try {
      const response = await getClient().post('/contacts', {
        name: provider.bankDetails?.accountHolderName || provider.name || 'BharatClap Provider',
        email: provider.email || undefined,
        // Never send a placeholder number to RazorpayX: it lands in the payout
        // KYC record. Providers register with a mobile, so this is always set;
        // if it somehow is not, let the API reject the contact instead of
        // inventing one.
        contact: provider.phone || undefined,
        type: getContactType(),
        reference_id: provider._id.toString(),
        notes: {
          provider_code: provider.provider_code || '',
        },
      });
      return response.data;
    } catch (err: any) {
      console.error('[RazorpayX] Error creating contact:', err.response?.data || err.message);
      throw new Error(err.response?.data?.error?.description || 'Failed to create RazorpayX Contact');
    }
  },

  /**
   * Create RazorpayX Fund Account (Bank Account) for Provider
   */
  async createFundAccount(contactId: string, bankDetails: any): Promise<RazorpayFundAccountResponse> {
    const auth = getRzpAuth();
    if (auth.isMock) {
      return {
        id: `fa_${contactId.slice(-8)}_${Date.now()}`,
        contact_id: contactId,
        account_type: 'bank_account',
        bank_account: {
          name: bankDetails.accountHolderName,
          ifsc: bankDetails.ifscCode,
          account_number: bankDetails.accountNumber,
        },
      };
    }

    const cleanAccount = String(bankDetails.accountNumber || '').trim();
    const cleanIfsc = String(bankDetails.ifscCode || '').trim().toUpperCase();

    try {
      // Idempotency: Paginate all fund accounts for this contact to find exact account+IFSC match
      // ponytail: RazorpayX default page size is 10; we walk all pages to avoid duplicate fund accounts
      // ceiling: linear scan, fine for the low hundreds a single contact would have
      let skip = 0;
      const pageSize = 25; // max items per page on RazorpayX
      let hasMore = true;
      while (hasMore) {
        const listRes = await getClient().get(
          `/fund_accounts?contact_id=${contactId}&count=${pageSize}&skip=${skip}`
        );
        const items = listRes.data?.items || [];
        const existing = items.find((fa: any) =>
          fa.active &&
          fa.account_type === 'bank_account' &&
          fa.bank_account?.ifsc?.toUpperCase() === cleanIfsc &&
          fa.bank_account?.account_number === cleanAccount
        );
        if (existing) {
          return existing;
        }
        hasMore = items.length === pageSize;
        skip += items.length;
      }

      const response = await getClient().post('/fund_accounts', {
        contact_id: contactId,
        account_type: 'bank_account',
        bank_account: {
          name: bankDetails.accountHolderName,
          ifsc: cleanIfsc,
          account_number: cleanAccount,
        },
      });
      return response.data;
    } catch (err: any) {
      console.error('[RazorpayX] Error managing fund account:', err.response?.data || err.message);
      throw new Error(err.response?.data?.error?.description || err.message || 'Failed to create RazorpayX Fund Account');
    }
  },

  /**
   * Validate a partner's customer-facing UPI VPA (not the payout account).
   * Uses RazorpayX penny-drop with an inline VPA fund account; the definitive
   * result arrives on the fund-account-validation webhook, keyed by this id.
   */
  async validateVpa(contactId: string, vpa: string): Promise<{ id: string; status: string }> {
    const auth = getRzpAuth();
    if (auth.isMock) {
      console.warn('[RazorpayX] MOCK MODE — validateVpa returning fake created status');
      return { id: `fav_mock_${Date.now()}`, status: 'created' };
    }
    try {
      const response = await getClient().post('/fund_accounts/validations', {
        // account_number is REQUIRED by RazorpayX on a validation: it is the
        // account the ₹1 verification transfer is deducted from.
        account_number: resolveAccountNumber('VALIDATION'),
        fund_account: {
          account_type: 'vpa',
          vpa: { address: vpa },
          contact_id: contactId,
        },
        amount: 100,
        currency: 'INR',
      });
      return { id: response.data.id, status: response.data.status || 'created' };
    } catch (err: any) {
      // A missing account_number is our own misconfiguration: it must keep its
      // code and its message, otherwise the caller cannot tell "fix the
      // setting" apart from "the gateway said no".
      if (err instanceof RazorpayXConfigError) throw err;
      console.error('[RazorpayX] validateVpa error:', err.response?.data || err.message);
      throw new Error(err.response?.data?.error?.description || 'Failed to validate UPI VPA');
    }
  },

  /**
   * Fetch a VPA validation result by id (used by the manual refresh endpoint).
   */
  async getVpaValidation(validationId: string) {
    const auth = getRzpAuth();
    if (auth.isMock) {
      return { id: validationId, status: 'completed', results: { account_status: 'active', registered_name: null } };
    }
    try {
      const response = await getClient().get(`/fund_accounts/validations/${validationId}`);
      return response.data;
    } catch (err: any) {
      console.error('[RazorpayX] getVpaValidation error:', err.response?.data || err.message);
      throw err;
    }
  },

  /**
   * Validate a RazorpayX Fund Account via penny-drop (async — result arrives via webhook)
   */
  async validateFundAccount(fundAccountId: string) {
    const auth = getRzpAuth();
    if (auth.isMock) {
      console.warn('[RazorpayX] MOCK MODE — validateFundAccount returning fake pending status');
      return { id: `fav_mock_${Date.now()}`, status: 'created' };
    }
    try {
      const response = await getClient().post('/fund_accounts/validations', {
        // account_number is REQUIRED by RazorpayX on a validation: it is the
        // account the ₹1 verification transfer is deducted from.
        account_number: resolveAccountNumber('VALIDATION'),
        fund_account: { id: fundAccountId },
        amount: 100,
        currency: 'INR',
      });
      return response.data;
    } catch (err: any) {
      console.error('[RazorpayX] validateFundAccount error:', err.response?.data || err.message);
      throw err;
    }
  },

  /**
   * Fetch ANY fund-account validation result by id (fav_...) — bank accounts
   * and VPAs share the /fund_accounts/validations endpoint. Used by the
   * stuck-verification recheck job when a webhook was missed.
   */
  async getValidation(validationId: string) {
    const auth = getRzpAuth();
    if (auth.isMock) {
      return { id: validationId, status: 'completed', results: { account_status: 'active', registered_name: null } };
    }
    try {
      const response = await getClient().get(`/fund_accounts/validations/${validationId}`);
      return response.data;
    } catch (err: any) {
      console.error('[RazorpayX] getValidation error:', err.response?.data || err.message);
      throw err;
    }
  },

  /**
   * Create RazorpayX Payout with X-Payout-Idempotency header
   */
  async createPayout(
    fundAccountId: string,
    amountRupees: number,
    idempotencyKey: string,
    narration = 'BharatClap Earnings Payout',
    /** Our own reference for the payout (max 40 chars) so RazorpayX and we agree on which transfer this is. */
    referenceId?: string | null
  ): Promise<RazorpayPayoutResponse> {
    const amountPaise = Money.toPaise(Money.from(amountRupees));
    const auth = getRzpAuth();

    if (auth.isMock) {
      const isMockFail = idempotencyKey.includes('FAIL');
      if (isMockFail) {
        throw {
          response: {
            status: 400,
            data: {
              error: {
                code: 'INVALID_ACCOUNT',
                description: 'Mock Beneficiary Bank Account Rejected Payout',
              },
            },
          },
        };
      }

      return {
        id: `pout_mock_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
        entity: 'payout',
        fund_account_id: fundAccountId,
        amount: amountPaise,
        currency: 'INR',
        status: 'processing',
        utr: `UTR${Date.now()}`,
        mode: 'NEFT',
        purpose: 'payout',
      };
    }

    try {
      // Fail closed: there is no safe fallback for the account number. RazorpayX
      // issues a different one for test and live, and it must be the account the
      // money is actually deducted from.
      const accountNumber = resolveAccountNumber('PAYOUT');
      const mode = getPayoutMode();
      const purpose = getPayoutPurpose();
      const queueIfLowBalance = getQueueIfLowBalance();
      const cleanNarration = sanitizeNarration(narration);
      const cleanReference = normalizePayoutReference(referenceId);

      const payload: Record<string, any> = {
        account_number: accountNumber,
        fund_account_id: fundAccountId,
        amount: amountPaise,
        currency: 'INR',
        mode,
        purpose,
        narration: cleanNarration,
        queue_if_low_balance: queueIfLowBalance,
      };
      if (cleanReference) payload.reference_id = cleanReference;

      const response = await getClient().post(
        '/payouts',
        payload,
        {
          headers: {
            'X-Payout-Idempotency': idempotencyKey,
          },
        }
      );
      return response.data;
    } catch (err: any) {
      console.error('[RazorpayX] Error creating payout:', err.response?.data || err.message);
      throw err;
    }
  },

  /**
   * Query Payout Status by Payout ID
   */
  async getPayoutStatus(payoutId: string): Promise<RazorpayPayoutResponse> {
    const auth = getRzpAuth();
    if (auth.isMock) {
      return {
        id: payoutId,
        entity: 'payout',
        fund_account_id: 'fa_mock',
        amount: 10000,
        currency: 'INR',
        status: 'processed',
        utr: `UTR_CONFIRMED_${Date.now()}`,
      };
    }

    try {
      const response = await getClient().get(`/payouts/${payoutId}`);
      return response.data;
    } catch (err: any) {
      console.error('[RazorpayX] Error querying payout status:', err.response?.data || err.message);
      throw err;
    }
  },

  /**
   * Find a payout by the `reference_id` we sent with it.
   *
   * This is the only handle we have when the payout call timed out: the
   * gateway never answered, so there is no payout id, only the reference we
   * asked for. RazorpayX stores `reference_id` against the payout, but the
   * public API does not document a lookup by it, so the documented filter is
   * tried first and the payout list is walked as a fallback.
   *
   * Returns null when the gateway cannot answer - the caller must then treat
   * the outcome as UNKNOWN and must not retry the payment.
   */
  async findPayoutByReference(referenceId: string): Promise<RazorpayPayoutResponse | null> {
    const auth = getRzpAuth();
    if (auth.isMock) {
      // A mock payout never reaches a gateway that could be asked about it.
      return null;
    }

    const clean = normalizePayoutReference(referenceId);
    if (!clean) return null;

    // 1. The documented filter, on accounts that support it.
    try {
      const res = await getClient().get(
        `/payouts?reference_id=${encodeURIComponent(clean)}&count=1`
      );
      const items = res.data?.items || [];
      const found = items.find(
        (p: any) => normalizePayoutReference(p?.reference_id || '') === clean
      );
      if (found) return found;
    } catch (err: any) {
      console.warn(
        `[RazorpayX] reference_id lookup unavailable (${err.response?.status || err.message}) - falling back to the payout list`
      );
    }

    // 2. Walk the payout list until the reference shows up.
    try {
      const pageSize = 25;
      let skip = 0;
      for (let page = 0; page < 4; page += 1) {
        const res = await getClient().get(`/payouts?count=${pageSize}&skip=${skip}`);
        const items = res.data?.items || [];
        if (items.length === 0) break;
        const found = items.find(
          (p: any) => normalizePayoutReference(p?.reference_id || '') === clean
        );
        if (found) return found;
        if (items.length < pageSize) break;
        skip += items.length;
      }
    } catch (err: any) {
      console.error(
        `[RazorpayX] Error listing payouts for reference ${clean}:`,
        err.response?.data || err.message
      );
    }

    return null;
  },
};

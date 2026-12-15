import { Pool, PoolClient } from 'pg';
import { sendProviderNotification } from './internalApi';

/**
 * Shared RazorpayX bank-account verification logic:
 *  - used by the fund_account.validation webhook AND the stuck-verification
 *    recheck job so both apply identical verdict rules and side effects.
 */

export interface BankProviderRow {
  id: string;
  user_id?: string | null;
  account_holder_name?: string | null;
  bank_status?: string | null;
}

/** Loose token-overlap match between the bank's registered name and the entered name. */
export function namesMatch(registered?: string | null, entered?: string | null): boolean {
  if (!registered || !entered) return false;
  const clean = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, ' ').trim();
  const rWords = clean(registered).split(/\s+/);
  const eWords = clean(entered).split(/\s+/);
  return rWords.some(w => eWords.includes(w));
}

/**
 * Extract the verification entity from a fund_account.validation webhook payload.
 * RazorpayX keys the object by the dotted event name: payload["fund_account.validation"].entity
 */
export function extractValidationEntity(payload: any): any {
  return (
    payload?.['fund_account.validation']?.entity ??
    payload?.fund_account?.validation?.entity ??
    payload?.validation?.entity ??
    payload?.validation
  );
}

/** The bank-account id (fa_...) the validation belongs to, per RazorpayX payload shape. */
export function extractFundAccountId(payload: any, validationEntity: any): string | null {
  return (
    payload?.['fund_account.validation']?.entity?.fund_account?.id ??
    validationEntity?.fund_account?.id ??
    validationEntity?.fund_account_id ??
    payload?.fund_account?.entity?.id ??
    null
  );
}

/**
 * Record a penny-drop attempt BEFORE the call goes out: a request that dies
 * mid-flight (process crash, network reset) must still consume the budget,
 * otherwise a permanently failing account is retried for ever. Shared by the
 * payout path that auto-creates a fund account and by the recheck job.
 */
export async function recordValidationAttempt(pool: Pool | PoolClient, providerId: string): Promise<void> {
  await pool.query(
    `UPDATE provider.provider_bank_details
     SET validation_attempt_count = validation_attempt_count + 1,
         last_validation_attempt_at = NOW(),
         updated_at = NOW()
     WHERE provider_id = $1`,
    [providerId]
  );
}

/**
 * Apply a terminal validation result (from webhook or polling) to the provider's
 * bank row: "completed" alone is NOT a pass — the account must also be reported
 * active and the registered name must match, otherwise it is a failure with a
 * stored reason plus a provider notification asking them to re-enter details.
 */
export async function applyValidationOutcome(
  pool: Pool,
  provider: BankProviderRow,
  validation: any
): Promise<'verified' | 'rejected'> {
  const isComplete = String(validation?.status || '').toLowerCase() === 'completed';
  const accountStatus = validation?.results?.account_status;
  const registeredName = validation?.results?.registered_name;

  // provider_bank_details.status CHECK allows pending|verified|rejected only.
  let bankStatus: 'verified' | 'rejected';
  let failureReason: string | null = null;

  if (isComplete && accountStatus === 'active') {
    if (namesMatch(registeredName, provider.account_holder_name)) {
      bankStatus = 'verified';
    } else {
      bankStatus = 'rejected';
      failureReason = `Account holder name mismatch — bank records show "${registeredName || 'unavailable'}". Re-enter the exact name on your bank account or use an account in the registered name.`;
    }
  } else {
    bankStatus = 'rejected';
    failureReason =
      validation?.results?.failure_reason ||
      (isComplete
        ? `Bank reported account as ${accountStatus || 'inactive/invalid'}`
        : 'Bank account verification did not complete');
  }

  await pool.query(
    `UPDATE provider.providers
     SET razorpay_account_status = $1, updated_at = NOW()
     WHERE id = $2`,
    [bankStatus === 'verified' ? 'VERIFIED' : 'FAILED', provider.id]
  );

  await pool.query(
    `UPDATE provider.provider_bank_details
     SET status = $1::text,
         failure_reason = $2,
         verified_at = CASE WHEN $1::text = 'verified' THEN NOW() ELSE verified_at END,
         -- A verdict ends the retry ladder: "verified" clears the escalation and
         -- resets the budget for a future bank change, "rejected" is parked for
         -- the provider to act on (and shows up in the admin bank-hold report).
         manual_attention_required = ($1::text = 'rejected'),
         manual_attention_reason = CASE WHEN $1::text = 'rejected' THEN $2 ELSE NULL END,
         validation_attempt_count = CASE WHEN $1::text = 'verified' THEN 0 ELSE validation_attempt_count END,
         last_validation_attempt_at = CASE WHEN $1::text = 'verified' THEN NULL ELSE last_validation_attempt_at END,
         updated_at = NOW()
     WHERE provider_id = $3::uuid`,
    [bankStatus, failureReason, provider.id]
  );

  if (bankStatus === 'rejected' && provider.bank_status !== 'rejected' && provider.user_id) {
    sendProviderNotification(
      String(provider.user_id),
      'Bank Account Verification Failed',
      `${failureReason}. Please re-enter your bank details to continue receiving payouts.`,
      'payment_alert',
      { bank_details_status: 'rejected' }
    ).catch(err => console.error('[BANK_VERIFICATION] Failure notification failed:', err));
  }

  console.log(
    `[BANK_VERIFICATION] Provider ${provider.id} bank status -> ${bankStatus}${failureReason ? ` (${failureReason})` : ''}`
  );
  return bankStatus;
}

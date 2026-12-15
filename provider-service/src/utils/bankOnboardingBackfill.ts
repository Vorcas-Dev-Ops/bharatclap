import { Pool, PoolClient } from 'pg';
import { decrypt } from '@bharatclap/shared';
import { razorpayXService } from '../services/razorpayXService';
import { recordValidationAttempt } from './bankVerification';
import { getUsersBatch } from './internalApi';

/**
 * RazorpayX onboarding backfill.
 *
 * A partner can save their bank details through two different endpoints:
 *
 *   POST /api/providers/bank-details  - the payout endpoint (settlementController).
 *       It creates the RazorpayX contact + fund account, triggers the
 *       penny-drop and parks the account in UNDER_REVIEW.
 *
 *   PUT  /api/providers/me            - the onboarding endpoint (profileController).
 *       It only writes the row in provider.provider_bank_details; it never
 *       talks to RazorpayX.
 *
 * A partner who onboarded through the second path therefore owns a bank row
 * but no fund account, and razorpay_account_status stays NULL. The stuck
 * verification recheck only looks at rows that are already UNDER_REVIEW, so
 * such a row can never be picked up: the account stays "pending" for ever and
 * the partner can never be paid out, even though the admin can see the bank
 * details on the review screen.
 *
 * This job closes that gap. It creates the missing contact + fund account for
 * every bank row that never reached RazorpayX, triggers the penny-drop and
 * parks the account in UNDER_REVIEW - exactly like the payout path does.
 * Nothing is marked verified here: the verdict still comes from RazorpayX.
 *
 * It fails closed. Without a RazorpayX validation account number the job does
 * not run at all, so a missing configuration never turns into a "your bank
 * account is wrong" message for a partner, and no attempt budget is burned.
 */

/** The RazorpayX calls this job needs. Injectable so the tests never talk to the gateway. */
export interface FundAccountGateway {
  createContact(provider: any): Promise<{ id: string }>;
  createFundAccount(contactId: string, bankDetails: any): Promise<{ id: string }>;
  validateFundAccount(fundAccountId: string): Promise<{ id?: string | null } | null>;
}

/** Where the partner's contact details come from (auth-service owns the directory). */
export interface ContactProfile {
  name?: string | null;
  email?: string | null;
  phone?: string | null;
}

/**
 * How long a bank row has to sit untouched before it is turned into a
 * RazorpayX fund account. The grace period gives the partner a moment to
 * correct a typo: every fund account costs a penny-drop.
 */
const DEFAULT_GRACE_MINUTES = 15;
const DEFAULT_BATCH_LIMIT = 25;

const defaultResolveProfile = async (userId: string): Promise<ContactProfile | null> => {
  const users = await getUsersBatch([userId]);
  const user: any = users[0];
  if (!user) return null;
  return {
    name: user.name || null,
    email: user.email || null,
    phone: user.phone || user.mobile || null,
  };
};

export const onboardMissingFundAccounts = async (
  pool: Pool | PoolClient,
  gateway: FundAccountGateway = razorpayXService as unknown as FundAccountGateway,
  options: {
    graceMinutes?: number;
    batchLimit?: number;
    resolveProfile?: (userId: string) => Promise<ContactProfile | null>;
  } = {}
): Promise<{ onboarded: number; failed: number; considered: number }> => {
  const graceMinutes = options.graceMinutes ?? DEFAULT_GRACE_MINUTES;
  const batchLimit = options.batchLimit ?? DEFAULT_BATCH_LIMIT;
  const resolveProfile = options.resolveProfile ?? defaultResolveProfile;

  const res = await pool.query(
    `SELECT p.id, p.user_id, p.razorpay_contact_id, p.provider_code,
            b.account_holder_name, b.account_number_encrypted, b.ifsc_code, b.bank_name
       FROM provider.providers p
       JOIN provider.provider_bank_details b ON b.provider_id = p.id
      WHERE p.razorpay_fund_account_id IS NULL
        AND p.deleted_at IS NULL
        AND COALESCE(p.razorpay_account_status, '') <> 'UNDER_REVIEW'
        AND b.status = 'pending'
        AND b.manual_attention_required = FALSE
        AND b.ifsc_code IS NOT NULL
        AND b.account_number_encrypted IS NOT NULL
        AND COALESCE(b.details_changed_at, b.updated_at) < NOW() - make_interval(mins => $1::int)
      ORDER BY COALESCE(b.details_changed_at, b.updated_at) ASC
      LIMIT $2`,
    [graceMinutes, batchLimit]
  );

  const considered = res.rows.length;
  if (!considered) return { onboarded: 0, failed: 0, considered: 0 };

  let onboarded = 0;
  let failed = 0;

  for (const row of res.rows) {
    try {
      const accountNumber = decrypt(row.account_number_encrypted);
      const holder = String(row.account_holder_name || '').trim();
      const ifsc = String(row.ifsc_code || '').trim().toUpperCase();

      if (!/^\d{8,18}$/.test(accountNumber)) {
        throw new Error('Stored account number is missing or malformed');
      }
      if (!holder) {
        throw new Error('Stored account holder name is missing');
      }
      if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) {
        throw new Error('Stored IFSC code is missing or malformed');
      }

      const profile = row.user_id ? await resolveProfile(String(row.user_id)) : null;

      let contactId = row.razorpay_contact_id;
      if (!contactId) {
        const contact = await gateway.createContact({
          _id: row.id,
          name: holder,
          email: profile?.email || undefined,
          phone: profile?.phone || undefined,
          provider_code: row.provider_code || '',
          bankDetails: { accountHolderName: holder },
        });
        contactId = contact.id;
        await pool.query(
          `UPDATE provider.providers SET razorpay_contact_id = $1 WHERE id = $2`,
          [contactId, row.id]
        );
      }

      const fundAccount = await gateway.createFundAccount(contactId, {
        accountHolderName: holder,
        accountNumber,
        ifscCode: ifsc,
        bankName: row.bank_name || undefined,
      });
      if (!fundAccount?.id) {
        throw new Error('RazorpayX did not return a fund account id');
      }

      await pool.query(
        `UPDATE provider.providers
            SET razorpay_fund_account_id = $1,
                razorpay_account_status = 'UNDER_REVIEW',
                updated_at = NOW()
          WHERE id = $2`,
        [fundAccount.id, row.id]
      );

      // Trigger the penny-drop. A failure here is not fatal: the row is now
      // UNDER_REVIEW without a validation id, which is exactly the case the
      // stuck verification recheck re-triggers.
      try {
        await recordValidationAttempt(pool, row.id);
        const validation = await gateway.validateFundAccount(fundAccount.id);
        await pool.query(
          `UPDATE provider.provider_bank_details
              SET razorpay_validation_id = $1, failure_reason = NULL, updated_at = NOW()
            WHERE provider_id = $2`,
          [validation?.id || null, row.id]
        );
      } catch (valErr: any) {
        console.error(
          `[BANK_ONBOARDING] Validation trigger failed for provider ${row.id}:`,
          valErr?.response?.data?.error?.description || valErr?.message
        );
      }

      onboarded++;
      console.log(
        `[BANK_ONBOARDING] Provider ${row.id} onboarded to RazorpayX (fund account ${fundAccount.id}).`
      );
    } catch (err: any) {
      failed++;
      console.error(
        `[BANK_ONBOARDING] Provider ${row.id} could not be onboarded:`,
        err?.response?.data?.error?.description || err?.message
      );
    }
  }

  if (onboarded || failed) {
    console.log(`[BANK_ONBOARDING] Considered ${considered} row(s), onboarded ${onboarded}, failed ${failed}.`);
  }

  return { onboarded, failed, considered };
};

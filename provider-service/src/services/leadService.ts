import { getDb } from '../config/db';
import { recordWalletChangeAndAudit } from './walletLedgerService';
import { emitToUser } from './socketService';
import { LeadRepository } from '../repositories/leadRepository';

/**
 * Money value of ONE lead credit (migration 092). A credit waives one lead
 * fee; the platform lead fee is ₹100.
 */
export const LEAD_FEE_CREDIT_VALUE = 100;

export interface LeadBalanceInfo {
  /** Credits the partner owns (each waives one ₹100 lead fee). */
  leadCredits: number;
  /** Leads the partner can still pay for out of the wallet. */
  walletLeads: number;
  /** Credits + wallet-derived leads: the total number of leads still available. */
  leadBalance: number;
  hasPriorityDispatch: boolean;
  activePackages: any[];
  burnRate7d: number;
  burnRate30d: number;
  burnRateLifetime: number;
  estimatedDaysRemaining: number | null;
  walletFallbackAvailable: boolean;
}

export const reserveLead = async (
  providerId: string,
  bookingId: string
) => {
  const db = getDb();
  const reservationId = `res_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;

  try {
    const res = await db.query(
      `INSERT INTO provider.lead_reservations (
         provider_id, booking_id, amount, status
       ) VALUES ($1, $2, 1, 'reserved')
       RETURNING *`,
      [providerId, bookingId]
    );
    return { ...res.rows[0], reservation_id: reservationId };
  } catch (_) {
    return null;
  }
};

export const broadcastLeadBalanceUpdate = async (providerId: string) => {
  try {
    const db = getDb();
    const provRes = await db.query(
      `SELECT user_id, wallet_balance, reserved_balance, credit_limit FROM provider.providers WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1`,
      [providerId]
    );
    const provider = provRes.rows[0];
    if (!provider) return;

    const balanceInfo = await getLeadBalance(providerId);
    emitToUser(String(provider.user_id), 'LEAD_BALANCE_UPDATED', {
      leadBalance: balanceInfo.leadBalance,
      remainingLeads: balanceInfo.leadBalance,
      activePackage: balanceInfo.activePackages[0]?.packageName || null,
      packageStatus: balanceInfo.activePackages[0]?.status || (balanceInfo.leadBalance > 0 ? 'ACTIVE' : 'LEADS_EXHAUSTED'),
      walletFallback: balanceInfo.leadBalance === 0,
      burnRate7d: balanceInfo.burnRate7d,
      estimatedDaysRemaining: balanceInfo.estimatedDaysRemaining,
    });
  } catch (err: any) {
    console.error('[LEAD_SERVICE] WebSocket broadcast failed:', err.message);
  }
};

export const commitDeduction = async (
  reservationId: string,
  bookingId: string
) => {
  const db = getDb();
  await db.query(
    `UPDATE provider.lead_reservations
     SET status = 'committed',
         updated_at = NOW()
     WHERE (booking_id::text = $1 OR id = public.try_uuid($1))
       AND status = 'reserved'`,
    [bookingId]
  );
  return { success: true };
};

export const deductLeadOrWallet = async (
  providerId: string,
  bookingId: string,
  subserviceId?: string,
  reservationId?: string
) => {
  const db = getDb();
  // Get fee config
  let fee = 100;
  if (subserviceId) {
    const feeRes = await db.query(
      `SELECT fee_amount FROM provider.lead_fee_configs WHERE category_id = public.try_uuid($1) LIMIT 1`,
      [subserviceId]
    );
    if (feeRes.rows[0]) fee = Number(feeRes.rows[0].fee_amount);
  }

  // Lead credits are spent BEFORE the wallet: one credit waives one lead fee
  // (₹100). Whatever the credit does not cover is charged to the wallet, so a
  // partner with no credits keeps paying exactly as before.
  let creditApplied = false;
  let remainingCredits: number | null = null;
  try {
    remainingCredits = await LeadRepository.consumeLeadCredit(providerId, String(bookingId));
    creditApplied = remainingCredits !== null;
  } catch (err: any) {
    // A ledger hiccup must never block the booking: fall through to the wallet.
    console.error('[LEAD_SERVICE] Lead credit consumption failed, falling back to wallet:', err.message);
  }

  const waived = creditApplied ? Math.min(fee, LEAD_FEE_CREDIT_VALUE) : 0;
  const chargeAmount = fee - waived;

  if (chargeAmount > 0) {
    try {
      // Deduct from wallet via ledger
      await recordWalletChangeAndAudit({
        providerId,
        amount: chargeAmount,
        type: 'deduction',
        action: 'Lead Fee Deduction',
        referenceType: 'LEAD_FEE_HOLD',
        source: 'System',
        reason: `Lead fee deduction for booking #${bookingId}`,
        referenceId: String(bookingId)
      });
    } catch (err: any) {
      // The credit was already spent — give it back so the partner is not
      // charged for a lead fee that was never collected.
      if (creditApplied) {
        try {
          await LeadRepository.refundLeadCredit(providerId, String(bookingId));
        } catch (refundErr: any) {
          console.error('[LEAD_SERVICE] Failed to return the lead credit after a wallet error:', refundErr.message);
        }
      }
      throw err;
    }
  }

  return {
    success: true,
    method: creditApplied ? (chargeAmount > 0 ? 'lead_credit_and_wallet' : 'lead_credit') : 'wallet',
    amount: chargeAmount,
    creditApplied,
    remainingCredits,
  };
};

export const refundLead = async (
  providerId: string,
  bookingId: string,
  reason: string = 'Provider Reassignment',
  bookingStage?: string,
  cancelledBy?: string,
  correlationId?: string,
  idempotencyKey?: string
) => {
  const db = getDb();
  const bkRef = String(bookingId);

  // Guard 1: Must have a prior deduction for this booking — either a wallet
  // charge or a spent lead credit.
  const txRes = await db.query(
    `SELECT amount FROM provider.wallet_transactions
     WHERE provider_id = public.try_uuid($1) AND type = 'deduction' AND reference_id = $2
     LIMIT 1`,
    [providerId, bkRef]
  );
  const tx = txRes.rows[0];

  // A lead credit that covered the fee is returned as a credit (the wallet was
  // never charged for it). The repository call is idempotent: a credit that was
  // already returned is never returned twice.
  let creditRefunded = false;
  let creditBalance: number | null = null;
  try {
    creditBalance = await LeadRepository.refundLeadCredit(providerId, bkRef);
    creditRefunded = creditBalance !== null;
  } catch (err: any) {
    console.error('[LEAD_SERVICE] refundLead credit refund failed:', err.message);
  }

  if (!tx && !creditRefunded) {
    // The booking may still have consumed a credit that was already returned:
    // that is an idempotent repeat, not a booking that never paid.
    const creditSpend = await db.query(
      `SELECT id FROM provider.lead_transactions
       WHERE provider_id = public.try_uuid($1) AND reference_type = 'lead_fee_credit' AND reference_id = $2
       LIMIT 1`,
      [providerId, bkRef]
    );
    if (creditSpend.rows[0]) {
      console.warn(`[LEAD_SERVICE] refundLead idempotent: credit already returned for provider=${providerId} booking=${bkRef}`);
      return { success: true, refundedAmount: 0, reason: 'already_refunded', creditRefunded: false };
    }
    // ponytail: no deduction → no refund. Don't create money from nothing.
    console.warn(`[LEAD_SERVICE] refundLead rejected: no deduction for provider=${providerId} booking=${bkRef}`);
    return { success: false, refundedAmount: 0, reason: 'no_prior_deduction' };
  }

  // Guard 2: Already refunded? (explicit check before hitting uniqueness constraint)
  const existingRefund = await db.query(
    `SELECT id FROM provider.wallet_transactions
     WHERE provider_id = public.try_uuid($1) AND reference_type = 'LEAD_FEE_REFUND' AND reference_id = $2
     LIMIT 1`,
    [providerId, bkRef]
  );
  if (existingRefund.rows[0]) {
    console.warn(`[LEAD_SERVICE] refundLead idempotent: already refunded for provider=${providerId} booking=${bkRef}`);
    return { success: true, refundedAmount: 0, reason: 'already_refunded', creditRefunded };
  }

  const refundAmount = tx ? Number(tx.amount) : 0;

  // Guard 3: Sanity — refund amount must be positive and match original deduction
  if (tx && (!refundAmount || refundAmount <= 0)) {
    console.warn(`[LEAD_SERVICE] refundLead rejected: invalid amount=${refundAmount} for provider=${providerId} booking=${bkRef}`);
    return { success: false, refundedAmount: 0, reason: 'invalid_amount', creditRefunded };
  }

  if (refundAmount > 0) {
    // recordWalletChangeAndAudit has composite uniqueness (LEAD_FEE_REFUND, bookingId) as DB backstop
    await recordWalletChangeAndAudit({
      providerId,
      amount: refundAmount,
      type: 'refund',
      action: 'Lead Fee Refund',
      referenceType: 'LEAD_FEE_REFUND',
      source: 'System',
      reason: `Refund lead fee: ${reason}`,
      referenceId: bkRef
    });
  }

  return { success: true, refundedAmount: refundAmount, creditRefunded };
};

export const expirePackages = async () => {
  const db = getDb();
  const res = await db.query(
    `UPDATE provider.lead_package_orders
     SET status = 'expired',
         updated_at = NOW()
     WHERE status = 'pending' AND created_at < NOW() - INTERVAL '30 days'`
  );
  return { expiredCount: res.rowCount || 0 };
};

export const releaseExpiredReservations = async () => {
  const db = getDb();
  const res = await db.query(
    `UPDATE provider.lead_reservations
     SET status = 'expired',
         updated_at = NOW()
     WHERE status = 'reserved' AND created_at < NOW() - INTERVAL '5 minutes'`
  );
  return { releasedCount: res.rowCount || 0 };
};

export const getLeadBalance = async (providerId: string): Promise<LeadBalanceInfo> => {
  const db = getDb();
  const pRes = await db.query(
    `SELECT wallet_balance, reserved_balance, credit_limit, is_wallet_blocked, lead_balance
     FROM provider.providers
     WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1`,
    [providerId]
  );
  const p = pRes.rows[0] || {};
  const walletBal = (Number(p.wallet_balance) || 0) - (Number(p.reserved_balance) || 0) + (Number(p.credit_limit) || 0);

  // Lead credits (migration 092) are spent before the wallet, so the total
  // number of leads a partner can still accept is credits + wallet leads.
  const leadCredits = Math.max(0, Number(p.lead_balance) || 0);
  const walletLeads = Math.max(0, Math.floor(walletBal / LEAD_FEE_CREDIT_VALUE));

  return {
    leadCredits,
    walletLeads,
    leadBalance: leadCredits + walletLeads,
    hasPriorityDispatch: false,
    activePackages: [],
    burnRate7d: 1,
    burnRate30d: 5,
    burnRateLifetime: 20,
    estimatedDaysRemaining: 30,
    walletFallbackAvailable: !p.is_wallet_blocked && walletBal >= LEAD_FEE_CREDIT_VALUE,
  };
};

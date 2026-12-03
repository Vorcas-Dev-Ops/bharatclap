import type { Pool } from 'pg';
import { getDb } from '../config/db';
import { recordWalletChangeAndAudit } from './walletLedgerService';
import { postPayoutReversalJournal } from '../utils/payoutJournal';

/**
 * Recovery of a payout that was marked paid and is then reversed by the bank.
 *
 * The webhook used to flip the settlement to `reversed`, send an admin
 * notification and stop. Everything the reversal implied was left undone:
 *
 *   - the books still showed the platform's bank account debited and the
 *     partner's payable cleared, although the transfer came back;
 *   - the COD dues that were netted against the payout stayed netted, so the
 *     provider owed nothing for money the platform got back;
 *   - the partner kept the cash, and nothing was recovered.
 *
 * The recovery has three independent steps. Each one is idempotent on its
 * own, because the webhook can be delivered more than once and a partial
 * failure must never double-apply a step:
 *
 *   1. the journal reversal - keyed on the original entry's transaction id;
 *   2. the COD offset restoration - keyed on `cod_offset_amount`, which is
 *      zeroed in the same transaction that gives the dues back;
 *   3. the wallet clawback - keyed on
 *      `(reference_type = 'SETTLEMENT_CLAWBACK', reference_id)`.
 */

export interface ReversalRecoveryParams {
  settlementId: string;
  providerId?: string | null;
  /** Cash that left the platform account and was returned by the bank. */
  transferAmount: number;
  /** Partner-collected dues that were netted against the payout. */
  codOffsetAmount: number;
  reason: string;
}

export interface ReversalRecoveryResult {
  journalPosted: boolean;
  journalReason?: string;
  /** How much COD dues was given back to the provider. */
  codOffsetRestored: number;
  walletClawback: 'applied' | 'already_applied' | 'queued' | 'skipped';
  clawbackAmount: number;
}

/** The audit action the COD offset path writes. */
const COD_OFFSET_AUDIT_ACTION = 'COD_DUES_NETTED_FROM_PAYOUT';

interface ConsumedDues {
  id: string;
  consumed: number;
}

/**
 * The per-row breakdown of the COD dues that were netted against the payout.
 *
 * The offset consumed the oldest `cod_pending` dues of the provider and may
 * have flipped them to `cod_settled`. Without the breakdown the consumed rows
 * cannot be given back, so the offset path records it in the audit trail of
 * the paying settlement.
 */
export function readConsumedDues(auditTrail: unknown): ConsumedDues[] {
  if (!Array.isArray(auditTrail)) return [];
  const entries = (auditTrail as any[]).filter(
    (entry) => entry && entry.action === COD_OFFSET_AUDIT_ACTION
  );
  if (entries.length === 0) return [];
  const latest = entries[entries.length - 1];
  const consumed = latest?.meta?.consumed;
  if (!Array.isArray(consumed)) return [];
  return consumed
    .map((row: any) => ({ id: String(row?.id || ''), consumed: Number(row?.consumed) || 0 }))
    .filter((row) => row.id && row.consumed > 0);
}

/**
 * Give the COD dues that were netted against the payout back to the provider.
 *
 * The provider's `cod_due_balance` was debited when the payout was prepared
 * and the consumed `cod_pending` rows had their dues reduced (or were settled
 * outright). A reversed payout never consumed them, so all of it has to come
 * back - otherwise the provider is asked to remit money the platform already
 * got back.
 *
 * The whole restoration runs in one transaction and ends by zeroing
 * `cod_offset_amount`. That column is the idempotency marker: a second call
 * finds it at zero and does nothing.
 */
async function restoreCodOffset(
  db: Pick<Pool, 'connect'>,
  params: { settlementId: string }
): Promise<{ restored: number; rowsRestored: number }> {
  const client = await db.connect();
  try {
    await client.query('BEGIN');

    // Read before locking anything: the provider row is locked first, in the
    // same order as the offset path takes it, so the two paths cannot
    // deadlock against each other.
    const peek = await client.query(
      `SELECT id, provider_id, cod_offset_amount
       FROM provider.provider_settlements
       WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1
       LIMIT 1`,
      [params.settlementId]
    );
    const peeked = peek.rows[0];
    if (!peeked || Number(peeked.cod_offset_amount || 0) <= 0) {
      // Nothing was offset, or it was already restored.
      await client.query('ROLLBACK');
      return { restored: 0, rowsRestored: 0 };
    }

    await client.query(
      `SELECT cod_due_balance FROM provider.providers WHERE id = $1 FOR UPDATE`,
      [peeked.provider_id]
    );

    const locked = await client.query(
      `SELECT id, provider_id, cod_offset_amount, audit_trail
       FROM provider.provider_settlements
       WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1
       FOR UPDATE`,
      [params.settlementId]
    );
    const settlement = locked.rows[0];
    const offset = Number(settlement?.cod_offset_amount || 0);
    if (!settlement || offset <= 0) {
      await client.query('ROLLBACK');
      return { restored: 0, rowsRestored: 0 };
    }

    // The provider owes the COD dues again.
    await client.query(
      `UPDATE provider.providers
       SET cod_due_balance = cod_due_balance + $1, updated_at = NOW()
       WHERE id = $2`,
      [offset, settlement.provider_id]
    );

    // Give the consumed rows their dues back and put the ones that were
    // settled outright back into the consumable pool.
    let rowsRestored = 0;
    for (const row of readConsumedDues(settlement.audit_trail)) {
      const updated = await client.query(
        `UPDATE provider.provider_settlements
         SET cod_due_amount = cod_due_amount + $1,
             status = CASE
               WHEN status = 'cod_settled' AND cod_due_amount = 0 THEN 'cod_pending'
               ELSE status
             END,
             updated_at = NOW()
         WHERE id = $2`,
        [row.consumed, row.id]
      );
      rowsRestored += updated.rowCount || 0;
    }

    // Zero the offset in the same transaction: this is the idempotency marker.
    await client.query(
      `UPDATE provider.provider_settlements
       SET cod_offset_amount = 0,
           audit_trail = COALESCE(audit_trail, '[]'::jsonb) || $2::jsonb,
           updated_at = NOW()
       WHERE id = $1 AND cod_offset_amount > 0`,
      [
        settlement.id,
        JSON.stringify([{
          action: 'COD_OFFSET_RESTORED_AFTER_REVERSAL',
          performed_by: 'system',
          timestamp: new Date().toISOString(),
          notes: `₹${offset.toFixed(2)} of COD dues that were netted against the reversed payout were given back to the provider (${rowsRestored} due row(s) restored).`,
          meta: { cod_offset_restored: offset, rows_restored: rowsRestored },
        }]),
      ]
    );

    await client.query('COMMIT');
    return { restored: offset, rowsRestored };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* connection already gone */ }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Take the reversed cash back out of the partner's wallet.
 *
 * The COD part of the payout is covered by the offset restoration and must
 * not be taken twice, so only the transferred amount is clawed back.
 *
 * When the wallet cannot cover it the debit is queued in the durable outbox:
 * the retry worker keeps trying, and the admin is told that the platform is
 * owed this money.
 */
async function clawbackFromWallet(
  db: Pick<Pool, 'query'>,
  params: { settlementId: string; providerId: string; amount: number; reason: string }
): Promise<'applied' | 'already_applied' | 'queued'> {
  const referenceId = `payout_reversal:${params.settlementId}`;
  try {
    const result = await recordWalletChangeAndAudit({
      providerId: params.providerId,
      amount: params.amount,
      type: 'deduction',
      action: 'Settlement Clawback - Payout Reversed',
      referenceType: 'SETTLEMENT_CLAWBACK',
      referenceId,
      source: 'SYSTEM_JOB',
      actorType: 'system',
      reason: `Payout for settlement ${params.settlementId} was reversed by the gateway - the amount is recovered from the wallet`,
      remarks: params.reason,
      metadata: { settlement_id: params.settlementId, source: 'payout_reversal' },
    });
    return result.alreadyProcessed ? 'already_applied' : 'applied';
  } catch (err: any) {
    console.error(
      `[PAYOUT-REVERSAL] Wallet clawback failed for settlement ${params.settlementId}: ${err?.message}`
    );
    try {
      await db.query(
        `INSERT INTO provider.wallet_outbox (event_id, provider_id, event_type, payload)
         VALUES ($1, $2, 'SETTLEMENT_CLAWBACK_RETRY', $3::jsonb)
         ON CONFLICT (event_id) DO NOTHING`,
        [
          `payout_reversal_clawback:${params.settlementId}`,
          params.providerId,
          JSON.stringify({
            providerId: params.providerId,
            amount: params.amount,
            referenceType: 'SETTLEMENT_CLAWBACK',
            referenceId,
            settlementId: params.settlementId,
            reason: `Payout reversal clawback for settlement ${params.settlementId}`,
            lastError: String(err?.message || err).slice(0, 500),
          }),
        ]
      );
    } catch (enqueueErr: any) {
      console.error(
        `[PAYOUT-REVERSAL] CRITICAL: clawback failed AND the retry could not be queued for settlement ${params.settlementId}: ${enqueueErr?.message}`
      );
    }
    return 'queued';
  }
}

/**
 * Unwind a payout that the bank reversed.
 *
 * Safe to call more than once: every step is idempotent on its own key.
 */
export async function recoverReversedSettlement(
  params: ReversalRecoveryParams
): Promise<ReversalRecoveryResult> {
  const db = getDb();

  // 1. The books: the transfer left the platform account and came back, so
  //    the payout entry has to be mirrored.
  const journal = await postPayoutReversalJournal({
    settlementId: params.settlementId,
    providerId: params.providerId,
    reason: params.reason,
  });

  // 2. The COD dues that were netted against the payout are owed again.
  let codOffsetRestored = 0;
  try {
    const restored = await restoreCodOffset(db, { settlementId: params.settlementId });
    codOffsetRestored = restored.restored;
  } catch (err: any) {
    console.error(
      `[PAYOUT-REVERSAL] COD offset restoration failed for settlement ${params.settlementId}: ${err?.message}`
    );
  }

  // 3. The cash: the partner still holds it, so it comes back out of the
  //    wallet. Only the transferred part - the COD part is covered by step 2.
  const clawbackAmount = Math.max(0, Number(params.transferAmount) || 0);
  let walletClawback: ReversalRecoveryResult['walletClawback'] = 'skipped';
  if (clawbackAmount > 0 && params.providerId) {
    walletClawback = await clawbackFromWallet(db, {
      settlementId: params.settlementId,
      providerId: String(params.providerId),
      amount: clawbackAmount,
      reason: params.reason,
    });
  }

  console.log(
    `[PAYOUT-REVERSAL] settlement=${params.settlementId} journal=${
      journal.posted ? 'posted' : `skipped(${journal.reason || 'unknown'})`
    } cod_restored=₹${codOffsetRestored.toFixed(2)} clawback=${walletClawback} amount=₹${clawbackAmount.toFixed(2)}`
  );

  return {
    journalPosted: journal.posted,
    journalReason: journal.reason,
    codOffsetRestored,
    walletClawback,
    clawbackAmount,
  };
}

/**
 * How often the payout of a settlement was reversed.
 *
 * The counter decides the idempotency key of the next payout: the key of the
 * reversed transfer may not be reused, because RazorpayX answers a reused key
 * with that same (reversed) payout instead of making a new transfer.
 */
export function countSettlementReversals(auditTrail: unknown): number {
  if (!Array.isArray(auditTrail)) return 0;
  return (auditTrail as any[]).filter(
    (entry) => entry && entry.action === 'PAYOUT_REVERSED_AFTER_PAID'
  ).length;
}

/**
 * Undo the wallet clawback of a reversed settlement when an admin re-opens it.
 *
 * The partner is paid again, so the money that was taken out of their wallet
 * has to go back, and a queued clawback must not fire after the settlement is
 * paid again.
 */
export async function restoreReversedSettlementClawback(params: {
  settlementId: string;
  providerId: string;
  /** The refund event, when the settlement was re-opened after a refund. */
  refundEventId?: string | null;
}): Promise<{ compensated: boolean; amount: number; retryCancelled: number }> {
  const db = getDb();
  const reversalReference = `payout_reversal:${params.settlementId}`;

  // A queued clawback must not run after the settlement is paid again.
  const cancelled = await db.query(
    `UPDATE provider.wallet_outbox
     SET status = 'PUBLISHED', updated_at = NOW()
     WHERE event_type = 'SETTLEMENT_CLAWBACK_RETRY'
       AND status IN ('PENDING', 'PROCESSING')
       AND (payload->>'settlementId' = $1 OR payload->>'referenceId' = ANY($2::text[]))
     RETURNING id`,
    [params.settlementId, [reversalReference, ...(params.refundEventId ? [params.refundEventId] : [])]]
  );

  // Only a clawback that actually went through is given back.
  const debit = await db.query(
    `SELECT amount FROM provider.wallet_transactions
     WHERE reference_type = 'SETTLEMENT_CLAWBACK'
       AND reference_id = ANY($1::text[])
       AND status = 'success'
     ORDER BY created_at DESC
     LIMIT 1`,
    [[reversalReference, ...(params.refundEventId ? [params.refundEventId] : [])]]
  );
  if (!debit.rows[0]) {
    return { compensated: false, amount: 0, retryCancelled: cancelled.rowCount || 0 };
  }

  const amount = Number(debit.rows[0].amount || 0);
  await recordWalletChangeAndAudit({
    providerId: params.providerId,
    amount,
    type: 'credit',
    action: 'Settlement Clawback Reversed',
    referenceType: 'SETTLEMENT_CLAWBACK_REVERSAL',
    referenceId: `payout_reversal_reopen:${params.settlementId}`,
    source: 'ADMIN',
    actorType: 'admin',
    reason: `Settlement ${params.settlementId} was re-opened after a payout reversal - the wallet clawback was given back`,
    metadata: { settlement_id: params.settlementId, source: 'payout_reversal_reopen' },
  });

  return { compensated: true, amount, retryCancelled: cancelled.rowCount || 0 };
}
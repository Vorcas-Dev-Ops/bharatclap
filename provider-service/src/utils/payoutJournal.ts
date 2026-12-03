import type { PoolClient } from 'pg';
import { postPayoutPaid, postReversal } from '@bharatclap/shared';
import { getDb } from '../config/db';

/**
 * Accounting for a settled payout.
 *
 * The RazorpayX transfer is an external HTTP call, so this can never join the
 * payout transaction. It runs immediately after the authoritative state
 * transition and is idempotent on the settlement id — the batch processor, the
 * reconciliation cron and the payout webhook can all reach this point and only
 * one journal entry will exist.
 *
 * A failure here must not roll back a real bank transfer, so it is logged and
 * never thrown: the settlement status stays the source of truth.
 */
export async function postPayoutSettlementJournal(params: {
  settlementId: string;
  providerId?: string | null;
  /** Money that actually left the platform bank account. */
  transferAmount: number;
  /** Partner-collected dues netted against the payout (no cash moved). */
  codOffsetAmount: number;
  reason: string;
  /**
   * Overrides the idempotency key of the entry.
   *
   * Normally the key is derived from the settlement (see
   * {@link resolvePayoutJournalTransactionId}); only a caller that knows a
   * better key should pass one.
   */
  transactionId?: string;
}): Promise<void> {
  const transfer = Math.max(0, Number(params.transferAmount) || 0);
  const offset = Math.max(0, Number(params.codOffsetAmount) || 0);

  if (transfer <= 0 && offset <= 0) return;

  const db = getDb();
  let client;
  try {
    client = await db.connect();
    await client.query('BEGIN');
    const transactionId =
      params.transactionId ||
      (await resolvePayoutJournalTransactionId(client, params.settlementId));
    await postPayoutPaid({
      client,
      transactionId,
      settlementId: params.settlementId,
      providerId: params.providerId ? String(params.providerId) : null,
      paidAmount: transfer,
      codOffset: offset,
      sourceService: 'provider-service',
    });
    await client.query('COMMIT');
    console.log(
      `[PAYOUT-JOURNAL] ${params.reason} settlement=${params.settlementId} transfer=₹${transfer.toFixed(2)} cod_offset=₹${offset.toFixed(2)} tx=${transactionId}`
    );
  } catch (err: any) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (_) { /* connection already gone */ }
    }
    console.error(
      `[PAYOUT-JOURNAL] Failed posting payout entry for settlement ${params.settlementId}: ${err?.message}`
    );
  } finally {
    if (client) client.release();
  }
}

/**
 * The idempotency key of the payout entry of a settlement.
 *
 * The first payout books `payout.paid:<settlementId>`. A settlement that was
 * paid, reversed and paid again needs a SECOND entry: the original entry is
 * immutable (migration 052 installs the immutability triggers) and the
 * reversal is a separate mirror entry, so a re-payment under the original key
 * would silently book nothing and the books would show a net of zero for a
 * transfer that really happened.
 *
 * The version is the number of reversals already posted for the settlement, so
 * the key is deterministic and a replay books the same entry.
 */
export async function resolvePayoutJournalTransactionId(
  client: PoolClient,
  settlementId: string
): Promise<string> {
  const res = await client.query(
    `SELECT COUNT(*)::int AS reversals
     FROM accounting.journal_entries
     WHERE reference_type = 'PAYOUT_REVERSED'
       AND settlement_id::text = $1`,
    [settlementId]
  );
  const reversals = Number(res.rows[0]?.reversals || 0);
  return reversals > 0
    ? `payout.paid:${settlementId}:r${reversals}`
    : `payout.paid:${settlementId}`;
}

/**
 * Reverse the payout entry of a settlement.
 *
 * A payout that was marked paid and is then reversed by the bank has to be
 * unwound in the books: the partner is owed the money again and the platform's
 * bank account got the transfer back. `postReversal` mirrors the legs of the
 * original entry and links back to it - the original row is never edited.
 *
 * The entry that is reversed is the newest PAYOUT_PAID entry that has not
 * been reversed yet, and the key is derived from that entry's transaction id,
 * so a replay of the same webhook books nothing new.
 *
 * A failure here never throws: the reversal is a correction on top of a
 * settled state, and the settlement status stays the source of truth.
 */
export async function postPayoutReversalJournal(params: {
  settlementId: string;
  providerId?: string | null;
  reason: string;
}): Promise<{ posted: boolean; entryId: string | null; reason?: string }> {
  const db = getDb();
  let client;
  try {
    client = await db.connect();
    await client.query('BEGIN');

    const originalRes = await client.query(
      `SELECT je.id, je.transaction_id
       FROM accounting.journal_entries je
       WHERE je.reference_type = 'PAYOUT_PAID'
         AND je.settlement_id::text = $1
         AND NOT EXISTS (
           SELECT 1 FROM accounting.journal_entries r
           WHERE r.reverses_entry_id = je.id
         )
       ORDER BY je.created_at DESC
       LIMIT 1`,
      [params.settlementId]
    );

    const original = originalRes.rows[0];
    if (!original) {
      await client.query('ROLLBACK');
      return { posted: false, entryId: null, reason: 'ORIGINAL_NOT_FOUND' };
    }

    const result = await postReversal({
      client,
      transactionId: `payout.reversed:${params.settlementId}:${original.transaction_id}`,
      originalTransactionId: String(original.transaction_id),
      referenceType: 'PAYOUT_REVERSED',
      referenceId: params.settlementId,
      description: 'Partner payout reversed by the gateway',
      settlementId: params.settlementId,
      providerId: params.providerId ? String(params.providerId) : null,
      sourceService: 'provider-service',
    });

    await client.query('COMMIT');
    console.log(
      `[PAYOUT-JOURNAL] ${params.reason} settlement=${params.settlementId} reversal=${
        result.posted ? 'posted' : 'skipped'
      } (${result.reason || 'ok'})`
    );
    return result;
  } catch (err: any) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (_) { /* connection already gone */ }
    }
    console.error(
      `[PAYOUT-JOURNAL] Failed posting payout reversal for settlement ${params.settlementId}: ${err?.message}`
    );
    return { posted: false, entryId: null, reason: 'ERROR' };
  } finally {
    if (client) client.release();
  }
}

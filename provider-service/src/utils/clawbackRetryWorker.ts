import { getDb } from '../config/db';
import { recordWalletChangeAndAudit } from '../services/walletLedgerService';

let pollerInterval: NodeJS.Timeout | null = null;

const MAX_ATTEMPTS = 5;

/**
 * #9: Settlement clawback retry worker.
 *
 * When a refund arrives for an already-paid settlement, the settlement is
 * marked 'refunded' and a wallet debit (clawback) is attempted. If that debit
 * fails, payoutRoutes enqueues a SETTLEMENT_CLAWBACK_RETRY row in
 * provider.wallet_outbox. This worker re-attempts those debits so the provider
 * does not keep money that was refunded to the customer.
 *
 * Safety:
 *  - recordWalletChangeAndAudit is idempotent on (reference_type, reference_id),
 *    so re-running after a partial success never double-debits.
 *  - Claiming uses FOR UPDATE SKIP LOCKED so multiple instances never process
 *    the same row twice.
 *  - After MAX_ATTEMPTS the row moves to DLQ for manual reconciliation.
 */
export const processClawbackRetryOutbox = async (): Promise<void> => {
  try {
    const pool = getDb();

    // Atomically claim a batch of pending (or stale-processing) clawback retries.
    const tasksRes = await pool.query(
      `UPDATE provider.wallet_outbox
       SET status = 'PROCESSING',
           attempts = attempts + 1,
           updated_at = NOW()
       WHERE id IN (
         SELECT id FROM provider.wallet_outbox
         WHERE event_type = 'SETTLEMENT_CLAWBACK_RETRY'
           AND (status = 'PENDING' OR (status = 'PROCESSING' AND updated_at < NOW() - INTERVAL '5 minutes'))
           AND attempts < $1
         ORDER BY created_at ASC
         LIMIT 10
         FOR UPDATE SKIP LOCKED
       ) RETURNING *`,
      [MAX_ATTEMPTS]
    );

    if (tasksRes.rows.length === 0) return;

    for (const task of tasksRes.rows) {
      const payload = task.payload || {};
      const attempts = task.attempts;
      try {
        await recordWalletChangeAndAudit({
          providerId: String(payload.providerId || task.provider_id),
          amount: Number(payload.amount),
          type: 'deduction',
          action: 'Settlement Clawback - Customer Refund',
          referenceType: payload.referenceType || 'SETTLEMENT_CLAWBACK',
          referenceId: String(payload.referenceId || payload.refundEventId),
          source: 'SYSTEM_JOB',
          reason: payload.reason || `Clawback retry for booking ${payload.bookingId}`
        });

        await pool.query(
          `UPDATE provider.wallet_outbox SET status = 'PUBLISHED', updated_at = NOW() WHERE id = $1`,
          [task.id]
        );
        console.log(`[CLAWBACK-RETRY] ✅ Recovered clawback debit for refund ${payload.refundEventId} (attempt ${attempts})`);
      } catch (err: any) {
        const nextStatus = attempts >= MAX_ATTEMPTS ? 'DLQ' : 'PENDING';
        await pool.query(
          `UPDATE provider.wallet_outbox SET status = $1, payload = payload || jsonb_build_object('lastError', $2::text), updated_at = NOW() WHERE id = $3`,
          [nextStatus, err.message, task.id]
        );
        console.warn(`[CLAWBACK-RETRY] ⚠️ Retry failed for refund ${payload.refundEventId} (attempt ${attempts}, next=${nextStatus}): ${err.message}`);
      }
    }
  } catch (error: any) {
    console.error('[CLAWBACK-RETRY ERROR]', error.message);
  }
};

export const startClawbackRetryWorker = (intervalMs: number = 30000): NodeJS.Timeout => {
  if (pollerInterval) return pollerInterval;
  console.log(`[CLAWBACK-RETRY] 🚀 Initialized settlement clawback retry poller (every ${intervalMs / 1000}s)`);
  pollerInterval = setInterval(processClawbackRetryOutbox, intervalMs);
  return pollerInterval;
};

export const stopClawbackRetryWorker = () => {
  if (pollerInterval) {
    clearInterval(pollerInterval);
    pollerInterval = null;
  }
};

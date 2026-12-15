/**
 * refundEvalOutboxPoller.ts
 *
 * Polls booking.refund_evaluation_outbox for PENDING rows and calls the
 * refund-service /api/refunds/internal/evaluate endpoint.
 *
 * Idempotency: each outbox row carries event_id = 'refund_<booking_id>'.
 * The refund-service uses the same string as its x-idempotency-key, so
 * repeated calls (retries, crashes, both cancel paths firing) produce at
 * most ONE refund row in payment.refunds per booking.
 */
import axios from 'axios';
import { getInternalServiceKey } from '@bharatclap/shared';
import { OutboxRepository } from '../repositories/outboxRepository';

let isProcessing = false;

export const processRefundEvalOutbox = async () => {
  if (isProcessing) return;
  isProcessing = true;

  try {
    const pending = await OutboxRepository.fetchPendingRefundEvaluations(20);
    if (pending.length === 0) return;

    const refundServiceUrl = process.env.REFUND_SERVICE_URL || 'http://127.0.0.1:5007';
    const internalKey = getInternalServiceKey();

    for (const entry of pending) {
      try {
        const body: Record<string, any> = {
          booking_id: String(entry.booking_id),
          reason: entry.reason || 'CUSTOMER_CANCELLATION',
        };
        if (Number(entry.cancellation_fee) > 0) {
          body.cancellation_fee = Number(entry.cancellation_fee);
        }

        const response = await axios.post(
          `${refundServiceUrl}/api/refunds/internal/evaluate`,
          body,
          {
            headers: {
              'x-internal-service-key': internalKey,
              'x-idempotency-key': entry.event_id,   // 'refund_<booking_id>'
              'Content-Type': 'application/json',
            },
            timeout: 10_000,
          }
        );

        if (response.data?.action) {
          await OutboxRepository.markRefundEvaluationPublished(entry.id);
          console.log(`[REFUND EVAL OUTBOX] Processed ${entry.event_id}: ${response.data.action}`);
        } else {
          await OutboxRepository.markRefundEvaluationFailed(entry.id, 'Unexpected response shape');
        }
      } catch (err: any) {
        const msg = err.response?.data?.message || err.message;
        await OutboxRepository.markRefundEvaluationFailed(entry.id, msg);
        console.error(`[REFUND EVAL OUTBOX] Failed for ${entry.event_id}: ${msg}`);
      }
    }
  } catch (err: any) {
    console.error('[REFUND EVAL OUTBOX POLLER ERROR]', err.message);
  } finally {
    isProcessing = false;
  }
};

export const startRefundEvalOutboxPoller = () => {
  setTimeout(processRefundEvalOutbox, 12_000);
  const interval = setInterval(processRefundEvalOutbox, 30_000);
  return interval;
};

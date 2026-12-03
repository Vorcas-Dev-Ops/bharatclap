import axios from 'axios';
import { OutboxRepository } from '../repositories/outboxRepository';
import { getDb } from '../config/db';

const MAX_ATTEMPTS = 10;

let isProcessing = false;

// rating_outbox.status only admits PENDING / PROCESSING / PUBLISHED / DLQ. A
// failed delivery goes back to PENDING so the next tick retries it, and to DLQ
// once it has used up its attempts (fetchPendingRatings counts each pick-up).
const requeueOrPark = async (entry: any): Promise<void> => {
  const next = Number(entry.attempts) >= MAX_ATTEMPTS ? 'DLQ' : 'PENDING';
  try {
    await getDb().query(
      `UPDATE booking.rating_outbox SET status = $2, updated_at = NOW() WHERE id = $1`,
      [entry.id, next]
    );
  } catch (err: any) {
    console.error(`[RATING OUTBOX] Could not requeue ${entry.id}:`, err.message);
  }
};

export const processRatingOutbox = async () => {
  if (isProcessing) return;
  isProcessing = true;

  try {
    const pending = await OutboxRepository.fetchPendingRatings(20);
    if (pending.length === 0) {
      isProcessing = false;
      return;
    }

    const providerServiceUrl = process.env.PROVIDER_SERVICE_URL || 'http://127.0.0.1:5003';
    const internalKey = process.env.INTERNAL_SERVICE_KEY || '';

    for (const entry of pending) {
      try {
        const response = await axios.post(
          `${providerServiceUrl}/api/internal/provider/submit-rating`,
          {
            providerId: String(entry.provider_id),
            rating: entry.rating,
            reviewId: String(entry.id),
            // rating_events is keyed on the booking, not the outbox row. Without
            // this the insert tripped its NOT NULL and the event log stayed empty.
            bookingId: String(entry.booking_id),
          },
          {
            headers: { 'x-internal-service-key': internalKey },
            timeout: 5000,
          }
        );

        if (response.data?.success) {
          await OutboxRepository.markRatingPublished(entry.id);
          console.log(`[RATING OUTBOX] ✅ Rating delivered for ${entry.id}`);
        } else {
          await requeueOrPark(entry);
        }
      } catch (err: any) {
        await requeueOrPark(entry);
        console.error(`[RATING OUTBOX] ⚠️ Retry failed for review ${entry.id}:`, err.message);
      }
    }
  } catch (err: any) {
    console.error('[RATING OUTBOX POLLER ERROR]', err.message);
  } finally {
    isProcessing = false;
  }
};

export const startRatingOutboxPoller = () => {
  setTimeout(processRatingOutbox, 10000);
  const interval = setInterval(processRatingOutbox, 30000);
  return interval;
};

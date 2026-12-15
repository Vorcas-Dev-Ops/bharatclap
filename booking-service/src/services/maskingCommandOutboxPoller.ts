import { OutboxRepository } from '../repositories/outboxRepository';
import { applyMaskingCommand, findSessionById } from '../modules/masking/masking.repository';
import { closeSession } from '../modules/masking/masking.service';

let isProcessing = false;

/**
 * Masking command outbox poller (consolidated — Stage 2).
 *
 * Claims PENDING rows from booking.masking_command_outbox (SKIP LOCKED),
 * invokes the LOCAL masking module's applyMaskingCommand() directly, and
 * marks the row DELIVERED on success. No HTTP hop — masking is embedded
 * in booking-service after the service consolidation.
 *
 * Version validation: applyMaskingCommand() compares the command's
 * booking_version against the stored session version. A stale command
 * returns { applied: false } — the poller treats that as delivered (the
 * intended state is already achieved).
 *
 * Transient failures leave the row PENDING for retry; after 5 attempts
 * it moves to DLQ.
 */
export const processMaskingCommandOutbox = async () => {
  if (isProcessing) return;
  isProcessing = true;

  try {
    const pending = await OutboxRepository.fetchPendingMaskingCommands(20);
    if (pending.length === 0) {
      isProcessing = false;
      return;
    }

    for (const entry of pending) {
      try {
        const receipt = await applyMaskingCommand({
          commandId: String(entry.command_id),
          bookingId: String(entry.booking_id),
          bookingVersion: Number(entry.booking_version),
          commandType: entry.command_type,
        });

        if (receipt.applied) {
          // If we cancelled a session, also release the virtual number
          // and invalidate route caches (same as the standalone service did)
          if (entry.command_type === 'cancel_session' && receipt.session_id) {
            const session = await findSessionById(receipt.session_id);
            if (session) {
              await closeSession(session, 'cancelled');
            }
          }
          await OutboxRepository.markMaskingCommandDelivered(entry.id);
          console.log(`[MASKING-OUTBOX] Delivered ${entry.command_type} for booking ${entry.booking_id} (cmd ${entry.command_id})`);
        } else {
          // Stale command or idempotent no-op — mark delivered without retry
          await OutboxRepository.markMaskingCommandDelivered(entry.id);
          console.log(`[MASKING-OUTBOX] Command ${entry.command_id} no-op (stale or idempotent), marked delivered`);
        }
      } catch (err: any) {
        await OutboxRepository.markMaskingCommandFailed(entry.id, err.message || String(err));
        console.error(`[MASKING-OUTBOX ERROR] Failed processing command ${entry.command_id}: ${err.message}`);
      }
    }
  } catch (err: any) {
    console.error('[MASKING-OUTBOX POLLER ERROR]', err.message);
  } finally {
    isProcessing = false;
  }
};

export const startMaskingCommandOutboxPoller = () => {
  setTimeout(processMaskingCommandOutbox, 10000);
  const interval = setInterval(processMaskingCommandOutbox, 15000);
  return interval;
};

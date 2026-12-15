import { openSession, cancelSession } from '../modules/masking/masking.service';
import { OutboxRepository } from '../repositories/outboxRepository';

/**
 * Booking lifecycle -> number-masking session hooks.
 *
 * Two integration modes are supported:
 *
 * 1. **Transactional outbox** (preferred): `queueMaskingCommand*` writes a
 *    command row inside the booking's transaction. The local poller
 *    (maskingCommandOutboxPoller) invokes the embedded masking module
 *    directly — no HTTP hop. This is the pattern shown in the architecture
 *    diagram — the booking change and the masking command commit together.
 *
 * 2. **Direct in-process** (legacy fallback): `onBookingProviderAssigned` /
 *    `onBookingCancelled` call the masking module directly. These are
 *    best-effort fire-and-forget calls that run after the booking
 *    transaction commits. The masking scheduler safety-net also cancels
 *    sessions for terminal bookings.
 *
 * All hooks are best-effort: a masking failure must never block or roll
 * back the booking transaction.
 */

// ─── Transactional Outbox Hooks ────────────────────────────────────────────

export interface MaskingCommandContext {
  /** Transaction client (from withTransaction) */
  client: { query: (sql: string, params?: any[]) => Promise<any> };
  /** Booking UUID */
  bookingId: string;
  /** Booking version at the time of the state change */
  bookingVersion: number;
}

/**
 * Queue an open_session command inside the booking transaction.
 * The local poller invokes the embedded masking module directly.
 */
export async function queueMaskingOpenSession(ctx: MaskingCommandContext): Promise<void> {
  await OutboxRepository.insertMaskingCommand(ctx.client, {
    commandId: `mask_open_${ctx.bookingId}`,
    bookingId: ctx.bookingId,
    bookingVersion: ctx.bookingVersion,
    commandType: 'open_session',
  });
}

/**
 * Queue a cancel_session command inside the booking transaction.
 * The local poller invokes the embedded masking module directly.
 */
export async function queueMaskingCancelSession(ctx: MaskingCommandContext): Promise<void> {
  await OutboxRepository.insertMaskingCommand(ctx.client, {
    commandId: `mask_cancel_${ctx.bookingId}`,
    bookingId: ctx.bookingId,
    bookingVersion: ctx.bookingVersion,
    commandType: 'cancel_session',
  });
}

// ─── Direct In-Process Hooks (legacy fallback) ─────────────────────────────

export function onBookingProviderAssigned(bookingId: string): void {
  openSession(bookingId)
    .then(({ created }) => {
      if (created) console.log(`[BOOKING-MASKING] Session opened for booking ${bookingId}`);
    })
    .catch((err) => console.warn(`[BOOKING-MASKING] Could not open session for booking ${bookingId}: ${err.message}`));
}

export function onBookingProviderUnassigned(bookingId: string): void {
  void cancelLiveSession(bookingId, 'unassigned');
}

export function onBookingCancelled(bookingId: string): void {
  void cancelLiveSession(bookingId, 'cancelled');
}

async function cancelLiveSession(bookingId: string, cause: string): Promise<void> {
  try {
    const count = await cancelSession(bookingId);
    if (count > 0) {
      console.log(`[BOOKING-MASKING] Cancelled ${count} session(s) for ${cause} booking ${bookingId}`);
    }
  } catch (err: any) {
    console.warn(`[BOOKING-MASKING] Could not cancel session for booking ${bookingId}: ${err.message}`);
  }
}

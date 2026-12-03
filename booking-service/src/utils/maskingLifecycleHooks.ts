import { openSession, cancelSession } from '../modules/masking/masking.service';

/**
 * Booking lifecycle -> number-masking session hooks.
 *
 * Sessions are managed in-process (same DB, no HTTP hop) so the masking
 * feature follows the booking state machine:
 *   assign provider  -> open a call session (idempotent)
 *   unassign/cancel  -> cancel the live session and invalidate route caches
 *
 * All hooks are best-effort: a masking failure must never block or roll back
 * the booking transaction, so errors are logged and surfaced to the scheduler
 * safety net (which cancels sessions for terminal bookings).
 */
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

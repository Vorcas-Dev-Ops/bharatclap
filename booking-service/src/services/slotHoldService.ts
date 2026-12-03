import { getDb } from '../config/db';
import { mapBookingRow } from '../repositories/bookingRepository';
import { SlotHoldRepository, SlotHoldEntity } from '../repositories/slotHoldRepository';
import { logBookingActivity } from '../utils/activityLogger';
import { sendNotification, sendProviderNotification, triggerRefundEvaluationInternal } from '../utils/internalApi';

/**
 * Slot reservation for the scheduled-booking saga.
 *
 * acquire  → partner accepted, slot is reserved for SLOT_HOLD_TTL_MINUTES
 * finalize → payment confirmed (or COD), reservation becomes a booked slot
 * release  → cancelled / unassigned / declined
 * sweep    → payment window closed: the reservation expires and the booking moves
 *            to payment_failed when an attempt was made, or to expired when the
 *            customer never started paying
 */

const DEFAULT_TTL_MINUTES = 15;

export const slotHoldTtlMinutes = (): number => {
  const configured = Number(process.env.SLOT_HOLD_TTL_MINUTES);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_TTL_MINUTES;
};

/** "YYYY-MM-DD" for the given instant in IST, matching how slots are shown. */
const istDateKey = (value: Date): string => {
  const ist = new Date(value.getTime() + 5.5 * 60 * 60 * 1000);
  return ist.toISOString().slice(0, 10);
};

/** "HH:MM" for the given instant in IST — the key a slot is reserved under. */
const istTimeKey = (value: Date): string => {
  const ist = new Date(value.getTime() + 5.5 * 60 * 60 * 1000);
  return ist.toISOString().slice(11, 16);
};

/**
 * Methods that are already settled when the partner accepts, so the diagram's
 * "Skip online authorization" branch applies and the hold is finalised at once.
 */
const settlesOnAssignment = (paymentMethod?: string | null, paymentStatus?: string | null): boolean => {
  const method = String(paymentMethod || '').toLowerCase();
  const status = String(paymentStatus || '').toLowerCase();
  if (status === 'paid' || status === 'completed') return true;
  return method === 'cod' || method === 'cash' || method === 'provider_upi';
};

export interface AcquiredHold {
  ok: boolean;
  reason?: 'SLOT_CONFLICT' | 'BOOKING_NOT_FOUND' | 'NO_PROVIDER' | 'NO_SCHEDULE';
  hold?: SlotHoldEntity;
  finalized?: boolean;
}

export class SlotHoldService {
  /**
   * Reserve the partner slot for a booking that just got a provider.
   * Idempotent: a repeated accept returns the live hold instead of conflicting.
   */
  static async acquireForBooking(bookingId: string, actor?: string): Promise<AcquiredHold> {
    const db = getDb();
    const res = await db.query(
      `SELECT * FROM booking.bookings
       WHERE (id = public.try_uuid($1) OR booking_id = $1 OR legacy_mongo_id = $1)
         AND deleted_at IS NULL
       LIMIT 1`,
      [bookingId]
    );
    const booking = res.rows[0] ? mapBookingRow(res.rows[0]) : null;
    if (!booking) return { ok: false, reason: 'BOOKING_NOT_FOUND' };
    if (!booking.provider_id) return { ok: false, reason: 'NO_PROVIDER' };
    if (!booking.scheduled_at || isNaN(new Date(booking.scheduled_at).getTime())) {
      return { ok: false, reason: 'NO_SCHEDULE' };
    }

    const scheduledAt = new Date(booking.scheduled_at);
    const outcome = await SlotHoldRepository.acquire({
      bookingId: booking.id,
      providerId: String(booking.provider_id),
      slotDate: istDateKey(scheduledAt),
      slot: istTimeKey(scheduledAt),
      ttlMinutes: slotHoldTtlMinutes(),
    });

    if (!outcome.ok) {
      if (outcome.reason === 'SLOT_CONFLICT') {
        await logBookingActivity(booking.id, 'slot_hold_conflict', 'system', actor, {
          provider_id: booking.provider_id,
          slot_date: istDateKey(scheduledAt),
          slot: istTimeKey(scheduledAt),
        });
      }
      return { ok: false, reason: outcome.reason };
    }

    const hold = outcome.hold;

    // The diagram's COD band: nothing left to authorise, book the slot now.
    if (settlesOnAssignment((booking as any).payment_method, booking.payment_status)) {
      const booked = await SlotHoldRepository.finalize(booking.id);
      if (booked) {
        await logBookingActivity(booking.id, 'slot_booked', 'system', actor, {
          hold_id: booked.id,
          provider_id: booked.provider_id,
          slot_date: booked.slot_date,
          slot: booked.slot,
        });
        return { ok: true, hold: booked, finalized: true };
      }
    }

    if (!outcome.reused) {
      await logBookingActivity(booking.id, 'slot_held', 'system', actor, {
        hold_id: hold.id,
        provider_id: hold.provider_id,
        slot_date: hold.slot_date,
        slot: hold.slot,
        expires_at: hold.expires_at,
      });
    }

    return { ok: true, hold, finalized: false };
  }

  /** Payment confirmed (or admin force-confirmed): the hold becomes booked. */
  static async finalizeForBooking(bookingId: string, actor?: string): Promise<SlotHoldEntity | null> {
    const hold = await SlotHoldRepository.finalize(bookingId);
    if (hold) {
      await logBookingActivity(bookingId, 'slot_booked', 'system', actor, {
        hold_id: hold.id,
        provider_id: hold.provider_id,
        slot_date: hold.slot_date,
        slot: hold.slot,
      });
    }
    return hold;
  }

  /** Cancel / unassign / decline: give the slot back. */
  static async releaseForBooking(bookingId: string, reason: string, actor?: string): Promise<SlotHoldEntity | null> {
    const hold = await SlotHoldRepository.release(bookingId, reason);
    if (hold) {
      await logBookingActivity(bookingId, 'slot_released', 'system', actor, {
        hold_id: hold.id,
        provider_id: hold.provider_id,
        slot_date: hold.slot_date,
        slot: hold.slot,
        reason,
      });
    }
    return hold;
  }

  /**
   * Close holds whose payment window elapsed and move the booking to
   * payment_failed (an attempt was made and failed) or expired (nothing was
   * ever paid). Returns the number of bookings transitioned.
   */
  static async sweepExpiredHolds(): Promise<number> {
    const expired = await SlotHoldRepository.expireStale(100);
    if (expired.length === 0) return 0;

    const db = getDb();
    let transitioned = 0;

    for (const hold of expired) {
      try {
        const bRes = await db.query(
          `SELECT * FROM booking.bookings WHERE id = $1 AND deleted_at IS NULL LIMIT 1`,
          [hold.booking_id]
        );
        const booking = bRes.rows[0] ? mapBookingRow(bRes.rows[0]) : null;
        if (!booking) continue;

        const alreadySettled = settlesOnAssignment((booking as any).payment_method, booking.payment_status);
        const activeStatuses = ['pending', 'provider_searching', 'assigned', 'accepted', 'confirmed', 'ready_confirmed', 'payment_pending'];
        const isActive = activeStatuses.includes(String(booking.status).toLowerCase());

        if (!isActive) {
          await logBookingActivity(booking.id, 'slot_hold_expired', 'system', undefined, {
            hold_id: hold.id,
            booking_status: booking.status,
          });
          continue;
        }

        if (alreadySettled) {
          // The money side already completed; this needs a human, not a retry.
          await logBookingActivity(booking.id, 'slot_hold_expired_paid', 'system', undefined, {
            hold_id: hold.id,
            payment_status: booking.payment_status,
            payment_method: (booking as any).payment_method,
          });
          await sendNotification(
            String(booking.user_id),
            'Booking Slot Expired',
            `The reserved slot for booking ${booking.booking_id} was released. Our team is confirming your booking.`,
            'booking_alert',
            { booking_id: booking.id }
          ).catch(() => {});
          continue;
        }

        // The diagram splits hold expiry in two: an attempt that never landed is
        // PAYMENT_FAILED, a hold nobody tried to pay for simply EXPIRED. Any
        // payment row at all — even a Failed one — means money was in play.
        const attemptRes = await db.query(
          `SELECT EXISTS (
             SELECT 1 FROM payment.payments WHERE booking_id = $1
           ) AS attempted`,
          [booking.id]
        );
        const paymentAttempted = Boolean(attemptRes.rows[0]?.attempted);
        const nextStatus = paymentAttempted ? 'payment_failed' : 'expired';
        const releasedProviderId = booking.provider_id;
        const reason = paymentAttempted
          ? 'Payment window closed before the slot could be confirmed'
          : 'Reserved slot released: no payment was started before the hold expired';

        const updateRes = await db.query(
          `UPDATE booking.bookings
           SET status = $2,
               provider_id = NULL,
               accepted_at = NULL,
               cancellation_reason = $4,
               version = version + 1,
               updated_at = NOW()
           WHERE id = $1
             AND status = ANY($3::text[])
           RETURNING *`,
          [booking.id, nextStatus, activeStatuses, reason]
        );

        if ((updateRes.rowCount ?? 0) === 0) continue;
        transitioned++;

        await logBookingActivity(
          booking.id,
          paymentAttempted ? 'booking_payment_failed' : 'booking_slot_expired',
          'system',
          undefined,
          { hold_id: hold.id, status: nextStatus, reason }
        );

        await sendNotification(
          String(booking.user_id),
          paymentAttempted ? 'Payment Window Closed' : 'Reserved Slot Released',
          paymentAttempted
            ? `We could not confirm payment for booking ${booking.booking_id} in time, so the reserved slot was released. Please book again to retry.`
            : `The slot we held for booking ${booking.booking_id} was released because payment did not start in time. Please book again to pick a new slot.`,
          'booking_alert',
          { booking_id: booking.id }
        ).catch(() => {});

        // The partner was holding that slot too — tell them it is free again.
        if (releasedProviderId) {
          await sendProviderNotification(
            String(releasedProviderId),
            'Slot Released',
            `Booking ${booking.booking_id} was not confirmed in time, so the slot is open again.`,
            'booking_alert',
            { booking_id: booking.id }
          ).catch(() => {});
        }

        // Only worth a refund evaluation when money was actually in play.
        if (paymentAttempted) {
          await triggerRefundEvaluationInternal(String(booking.id), 'SLOT_HOLD_EXPIRED').catch(() => {});
        }
      } catch (err: any) {
        console.error(`[SLOT HOLD] failed to settle expired hold ${hold.id}:`, err.message);
      }
    }

    return transitioned;
  }
}

import { clearBookingCache } from './bookingCacheService';
import { dispatchBooking } from './bookingDispatchService';
import { expireJobRequestsForBookings, triggerRefundEvaluationInternal, sendNotification, sendProviderNotification, cleanupBookingTrackingInternal } from '../utils/internalApi';
import { RedisKeys } from '../utils/redisKeys';
import { BookingStatus } from '../constants/enums';
import redis from '../config/redis';
import { logSystem, getInternalServiceKey, withTransaction } from '@bharatclap/shared';
import { getDb } from '../config/db';
import { mapBookingRow } from '../repositories/bookingRepository';
import { logBookingActivity } from '../utils/activityLogger';
import axios from 'axios';

let workerInterval: NodeJS.Timeout | null = null;
const WORKER_ID = `worker_${Math.random().toString(36).substring(2, 8)}`;

export const processExpiredBookings = async (): Promise<number> => {
  try {
    const graceMinutes = Number(process.env.BOOKING_START_GRACE_MINUTES) || 60;
    const GRACE_PERIOD_MS = graceMinutes * 60 * 1000;
    const now = new Date();
    const cutoff = new Date(now.getTime() - GRACE_PERIOD_MS);
    const PROVIDER_SERVICE_URL = process.env.PROVIDER_SERVICE_URL || 'http://127.0.0.1:5003';
    const INTERNAL_KEY = getInternalServiceKey();
    const db = getDb();

    let processedCount = 0;

    // 1. Transition unstarted accepted bookings past scheduled time to 'delayed'
    const delayedRes = await db.query(
      `SELECT * FROM booking.bookings
       WHERE status = 'accepted'
         AND scheduled_at < $1
         AND scheduled_at >= $2
         AND started_at IS NULL
         AND deleted_at IS NULL`,
      [now, cutoff]
    );

    for (const row of delayedRes.rows) {
      const b = mapBookingRow(row);
      try {
        await db.query(
          `UPDATE booking.bookings SET status = 'delayed', version = version + 1, updated_at = NOW() WHERE id = $1`,
          [b.id]
        );

        await axios.post(`${PROVIDER_SERVICE_URL}/api/internal/emit`, {
          room: String(b.user_id),
          event: 'booking_status_update',
          data: { booking_id: b.id, status: 'delayed', message: 'Provider is running late.' }
        }, { headers: { 'x-internal-service-key': INTERNAL_KEY } }).catch(() => {});

        console.log(`[TIMEOUT WORKER] ⚠️ Booking ${b.booking_id} marked as DELAYED.`);
      } catch (err: any) {
        console.error(`[TIMEOUT WORKER] Error setting delayed status for ${b.id}:`, err.message);
      }
    }

    // 2. Close stale unassigned bookings: 'unassigned_timeout' when offers went
    //    out, 'no_availability' when no partner was ever offered the job.
    const staleRes = await db.query(
      `SELECT * FROM booking.bookings
       WHERE status IN ('pending', 'provider_searching')
         AND provider_id IS NULL
         AND deleted_at IS NULL
         AND (
           (provider_search_expires_at IS NOT NULL AND provider_search_expires_at <= $1)
           OR (provider_search_expires_at IS NULL AND scheduled_at < $2)
         )`,
      [now, cutoff]
    );

    for (const row of staleRes.rows) {
      const booking = mapBookingRow(row);
      const ownerToken = `${WORKER_ID}_${Date.now()}`;
      const lockKey = RedisKeys.timeoutLock(String(booking.id));

      try {
        const acquired = await redis.set(lockKey, ownerToken, 'EX', 120, 'NX').catch(() => null);
        if (!acquired) continue;

        // The funnel separates "no slot found" from "offers went out but nobody
        // took one": a booking no provider was ever offered cannot be blamed on
        // a partner ignoring it, so it closes as no_availability.
        const offersRes = await db.query(
          `SELECT EXISTS (
             SELECT 1 FROM provider.job_requests WHERE booking_id = $1
           ) AS had_offers`,
          [booking.id]
        );
        const hadOffers = Boolean(offersRes.rows[0]?.had_offers);
        const nextStatus = hadOffers ? 'unassigned_timeout' : 'no_availability';
        const cancellationReason = hadOffers
          ? 'No provider accepted within the search window'
          : 'No partner or slot was available for the requested time';

        // Atomic transition
        const updatedRes = await db.query(
          `UPDATE booking.bookings
           SET status = $2,
               cancelled_at = NOW(),
               cancellation_reason = $3,
               version = version + 1,
               updated_at = NOW()
           WHERE id = $1 AND status IN ('pending', 'provider_searching')
           RETURNING *`,
          [booking.id, nextStatus, cancellationReason]
        );

        if (updatedRes.rows.length === 0) {
          const currentLock = await redis.get(lockKey);
          if (currentLock === ownerToken) await redis.del(lockKey);
          continue;
        }

        await clearBookingCache(String(booking.id));
        await redis.del(RedisKeys.jobRequest(String(booking.id)), RedisKeys.bookingETA(String(booking.id))).catch(() => {});

        await expireJobRequestsForBookings([String(booking.id)]);
        await triggerRefundEvaluationInternal(String(booking.id), 'PROVIDER_SEARCH_TIMEOUT');

        await axios.post(`${PROVIDER_SERVICE_URL}/api/internal/emit`, {
          room: String(booking.user_id),
          event: 'booking_status_update',
          data: {
            booking_id: booking.id,
            status: nextStatus,
            message: hadOffers
              ? 'Sorry! We couldn\'t find a provider. Please try another time.'
              : 'No partner was available for this slot. Please pick another time.',
          }
        }, { headers: { 'x-internal-service-key': INTERNAL_KEY } }).catch(() => {});

        console.log(`[TIMEOUT WORKER] ⌛ Stale unassigned booking ${booking.booking_id} transitioned to ${nextStatus.toUpperCase()}.`);
        processedCount++;

        const currentLock = await redis.get(lockKey);
        if (currentLock === ownerToken) await redis.del(lockKey);
      } catch (err: any) {
        console.error(`[TIMEOUT WORKER ERROR] Failed processing stale unassigned booking ${booking.id}:`, err.message);
        logSystem(`Timeout worker error: ${booking.booking_id}`, { error_code: 'TIMEOUT_WORKER_ERROR', stack: err.stack, meta: { booking_id: String(booking.id) } });
      }
    }

    // 3. Find accepted/delayed bookings past grace period that were never started
    const expiredRes = await db.query(
      `SELECT * FROM booking.bookings
       WHERE status IN ('accepted', 'delayed', 'waiting_start_otp')
         AND scheduled_at < $1
         AND started_at IS NULL
         AND deleted_at IS NULL`,
      [cutoff]
    );

    for (const row of expiredRes.rows) {
      const booking = mapBookingRow(row);
      const ownerToken = `${WORKER_ID}_${Date.now()}`;
      const lockKey = RedisKeys.timeoutLock(String(booking.id));

      try {
        const acquired = await redis.set(lockKey, ownerToken, 'EX', 120, 'NX').catch(() => null);
        if (!acquired) {
          console.log(`[TIMEOUT WORKER] 🔒 Redispatch lock active for ${booking.id}, skipping.`);
          continue;
        }

        await expireJobRequestsForBookings([String(booking.id)]);

        // Record provider history, release lead fee, and log audit trail
        if (booking.provider_id) {
          await db.query(
            `INSERT INTO booking.booking_previous_providers (booking_id, provider_id, accepted_at, unassigned_at, reason)
             VALUES ($1, (SELECT id FROM auth.users WHERE id = public.try_uuid($2) OR legacy_mongo_id = $2 LIMIT 1), $3, NOW(), $4)`,
            [booking.id, booking.provider_id, booking.accepted_at || booking.created_at, `Service not started within ${graceMinutes}-min grace period`]
          ).catch(() => {});

          // Lock the booking row + insert lead refund in ONE transaction.
          // FOR UPDATE prevents a concurrent admin cancel from writing its own
          // lead refund between our status check and the INSERT. The key is
          // '<booking_id>:<provider_id>' — each provider gets exactly one credit.
          await withTransaction(db, async (client: any) => {
            const locked = await client.query(
              `SELECT status FROM booking.bookings WHERE id = $1 FOR UPDATE`,
              [booking.id]
            );
            const currentStatus = locked.rows[0]?.status;
            if (currentStatus && !['cancelled', 'rejected', 'completed', 'expired'].includes(currentStatus)) {
              await client.query(
                `INSERT INTO booking.lead_refund_outbox (event_id, booking_id, provider_id, status)
                 VALUES ($1, $2, $3::uuid, 'PENDING')
                 ON CONFLICT (event_id) DO NOTHING`,
                [`${booking.id}:${booking.provider_id}`, booking.id, booking.provider_id]
              );
            }
          }).catch(e => console.error('[TIMEOUT WORKER] Failed to enqueue lead refund outbox:', e.message));

          await logBookingActivity(
            booking.id,
            'PROVIDER_UNASSIGNED_TIMEOUT',
            'system',
            undefined,
            { provider_id: booking.provider_id, reason: `Service not started within ${graceMinutes}-min grace period` }
          ).catch(() => {});
        }

        const maxAttempts = Number(process.env.MAX_REDISPATCH_ATTEMPTS) || 3;
        const currentAttempts = (Number(row.redispatch_count) || 0) + 1;

        if (currentAttempts > maxAttempts) {
          await db.query(
            `UPDATE booking.bookings
             SET status = 'unassigned_timeout',
                 cancelled_at = NOW(),
                 cancellation_reason = $1,
                 provider_id = NULL,
                 redispatch_count = $2,
                 last_redispatch_at = NOW(),
                 version = version + 1,
                 updated_at = NOW()
             WHERE id = $3`,
            [`Exceeded maximum redispatch attempts (${currentAttempts - 1}/${maxAttempts})`, currentAttempts, booking.id]
          );

          await clearBookingCache(String(booking.id));
          await redis.del(RedisKeys.jobRequest(String(booking.id)), RedisKeys.bookingETA(String(booking.id))).catch(() => {});

          await logBookingActivity(
            booking.id,
            'BOOKING_UNASSIGNED_TIMEOUT',
            'system',
            undefined,
            { attempts: currentAttempts - 1, max_attempts: maxAttempts, reason: 'Exceeded maximum redispatch attempts' }
          ).catch(() => {});

          await triggerRefundEvaluationInternal(String(booking.id), 'MAX_REDISPATCH_EXCEEDED');

          console.log(`[TIMEOUT WORKER] ⛔ Booking ${booking.booking_id} reached MAX redispatch attempts (${maxAttempts}). Triggered refund evaluation.`);
          processedCount++;

          const currentLock = await redis.get(lockKey);
          if (currentLock === ownerToken) await redis.del(lockKey);
          continue;
        }

        // Active redispatch attempt
        await db.query(
          `UPDATE booking.bookings
           SET status = 'expired',
               cancelled_at = NOW(),
               cancellation_reason = $1,
               provider_id = NULL,
               redispatch_count = $2,
               last_redispatch_at = NOW(),
               version = version + 1,
               updated_at = NOW()
           WHERE id = $3`,
          [`Booking expired: provider missed start window (Attempt ${currentAttempts}/${maxAttempts})`, currentAttempts, booking.id]
        );

        await clearBookingCache(String(booking.id));
        await redis.del(RedisKeys.jobRequest(String(booking.id)), RedisKeys.bookingETA(String(booking.id))).catch(() => {});

        await logBookingActivity(
          booking.id,
          'BOOKING_EXPIRED_REDISPATCH',
          'system',
          undefined,
          { attempt: currentAttempts, max_attempts: maxAttempts, reason: 'Provider missed start window' }
        ).catch(() => {});

        await axios.post(`${PROVIDER_SERVICE_URL}/api/internal/emit`, {
          room: String(booking.user_id),
          event: 'booking_status_update',
          data: { booking_id: booking.id, status: 'expired', message: `Finding replacement provider (Attempt ${currentAttempts}/${maxAttempts})...` }
        }, { headers: { 'x-internal-service-key': INTERNAL_KEY } }).catch(() => {});

        dispatchBooking(String(booking.id)).catch(err => {
          console.error(`[TIMEOUT WORKER] Re-dispatch failed for ${booking.id}:`, err.message);
        });

        console.log(`[TIMEOUT WORKER] ⏰ Booking ${booking.booking_id} marked as EXPIRED & re-dispatched (${currentAttempts}/${maxAttempts}).`);
        processedCount++;

        const currentLock = await redis.get(lockKey);
        if (currentLock === ownerToken) await redis.del(lockKey);
      } catch (err: any) {
        console.error(`[TIMEOUT WORKER ERROR] Failed processing expired booking ${booking.id}:`, err.message);
      }
    }

    // 3b. Rejected bookings that haven't been reassigned within the timeout.
    //
    // When a provider rejects, the lifecycle handler sets status =
    // 'provider_searching' + rejected_at = NOW() + provider_search_expires_at
    // to the configured deadline. If no replacement provider has been assigned
    // by then, we cancel with a FULL refund (the platform failed to find a
    // partner — the customer should not pay).
    try {
      const rejectionTimeoutMin = Number(process.env.REJECTED_REASSIGNMENT_TIMEOUT_MINUTES) || 15;
      const rejectionCutoff = new Date(now.getTime() - rejectionTimeoutMin * 60 * 1000);

      const rejectedRes = await db.query(
        `SELECT * FROM booking.bookings
         WHERE rejected_at IS NOT NULL
           AND rejected_at < $1
           AND status IN ('provider_searching', 'rejected')
           AND provider_id IS NULL
           AND deleted_at IS NULL`,
        [rejectionCutoff]
      );

      for (const row of rejectedRes.rows) {
        const booking = mapBookingRow(row);
        const ownerToken = `${WORKER_ID}_${Date.now()}`;
        const lockKey = `timeout:rejected:${booking.id}`;

        try {
          const acquired = await redis.set(lockKey, ownerToken, 'EX', 120, 'NX').catch(() => null);
          if (!acquired) continue;

          const isPaid = booking.payment_status === 'paid' || booking.payment_status === 'completed';

          // Lock the booking row + cancel + write refund outbox in one
          // transaction. FOR UPDATE prevents a concurrent dispatch write-back
          // from assigning a provider between our status check and the cancel.
          await withTransaction(db, async (client: any) => {
            const locked = await client.query(
              `SELECT id, status FROM booking.bookings WHERE id = $1 FOR UPDATE`,
              [booking.id]
            );
            const currentStatus = locked.rows[0]?.status;
            if (!currentStatus || !['provider_searching', 'rejected'].includes(currentStatus)) {
              return; // A provider was assigned concurrently — skip.
            }

            await client.query(
              `UPDATE booking.bookings
               SET status = 'cancelled',
                   cancelled_by = 'admin',
                   cancel_reason = 'No replacement provider found after rejection within timeout',
                   cancelled_at = NOW(),
                   provider_id = NULL,
                   rejected_at = COALESCE(rejected_at, NOW()),
                   version = version + 1,
                   updated_at = NOW()
               WHERE id = $1`,
              [booking.id]
            );

            // Full refund — the platform failed to find a replacement.
            if (isPaid) {
              await client.query(
                `INSERT INTO booking.refund_evaluation_outbox
                   (event_id, booking_id, reason, status)
                 VALUES ($1, $2::uuid, 'REJECTION_TIMEOUT_FULL_REFUND', 'PENDING')
                 ON CONFLICT (event_id) DO NOTHING`,
                [`refund_${booking.id}`, booking.id]
              );
            }
          });

          await clearBookingCache(String(booking.id));
          await expireJobRequestsForBookings([String(booking.id)]);

          // Tracking cleanup: the booking was cancelled, so its tracking room
          // must end and every socket must be evicted from it.
          await cleanupBookingTrackingInternal(String(booking.id))
            .catch(err => console.error('[TIMEOUT-WORKER] Tracking cleanup failed:', err?.message));

          await sendNotification(
            String(booking.user_id),
            'Booking Cancelled',
            `Your booking ${booking.booking_id} has been cancelled. No replacement provider was found. A full refund has been initiated.`,
            'booking_alert',
            { booking_id: booking.id }
          ).catch(() => {});

          await logBookingActivity(
            booking.id,
            'REJECTION_TIMEOUT_CANCELLED',
            'system',
            undefined,
            { rejected_at: row.rejected_at, timeout_minutes: rejectionTimeoutMin, reason: 'No replacement provider found after rejection' }
          ).catch(() => {});

          console.log(`[TIMEOUT WORKER] ⛔ Booking ${booking.booking_id} cancelled (full refund) — no replacement after rejection.`);
          processedCount++;

          const currentLock = await redis.get(lockKey);
          if (currentLock === ownerToken) await redis.del(lockKey);
        } catch (err: any) {
          console.error(`[TIMEOUT WORKER ERROR] Failed processing rejected booking ${booking.id}:`, err.message);
        }
      }
    } catch (rejectedErr: any) {
      console.error('[TIMEOUT WORKER ERROR] Rejected bookings scan failed:', rejectedErr.message);
    }

    // 4. Service reminder before scheduled time (60-minute window)
    try {
      const reminderWindow = new Date(Date.now() + 60 * 60 * 1000);
      const upcomingRes = await db.query(
        `SELECT * FROM booking.bookings
         WHERE status = 'accepted'
           AND scheduled_at > $1
           AND scheduled_at <= $2
           AND deleted_at IS NULL`,
        [now, reminderWindow]
      );

      for (const row of upcomingRes.rows) {
        const booking = mapBookingRow(row);
        const redisKey = `booking:reminder:${booking.id}`;
        const lock = await redis.set(redisKey, 'sent', 'EX', 7200, 'NX').catch(() => null);
        if (lock) {
          const formattedTime = booking.time_slot || 'scheduled time';
          sendNotification(
            booking.user_id.toString(),
            'Service Reminder',
            `Reminder: Your service booking ${booking.booking_id} is scheduled for today at ${formattedTime}.`,
            'booking_alert',
            { booking_id: booking.id }
          ).catch(() => {});

          if (booking.provider_id) {
            sendProviderNotification(
              booking.provider_id.toString(),
              'Service Reminder',
              `Reminder: You have an upcoming service booking ${booking.booking_id} scheduled at ${formattedTime} today.`,
              'booking_alert',
              { booking_id: booking.id }
            ).catch(() => {});
          }
        }
      }
    } catch (reminderErr: any) {
      console.error('[TIMEOUT WORKER] Upcoming service reminders error:', reminderErr.message);
    }

    return processedCount;
  } catch (error: any) {
    console.error('[TIMEOUT WORKER ERROR]', error?.message || error);
    return 0;
  }
};

export const startTimeoutWorker = (intervalMs: number = 60000): void => {
  if (workerInterval) return;
  console.log('[TIMEOUT WORKER] 🚀 Started accepted & unassigned booking timeout worker (1-minute interval)');
  processExpiredBookings().catch(console.error);

  workerInterval = setInterval(() => {
    processExpiredBookings().catch(console.error);
  }, intervalMs);
};

export const stopTimeoutWorker = (): void => {
  if (workerInterval) {
    clearInterval(workerInterval);
    workerInterval = null;
  }
};

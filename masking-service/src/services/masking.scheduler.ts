import * as repo from '../repositories/masking.repository';
import * as maskingService from './masking.service';
import redis from '../config/redis';
import { withLock } from '@bharatclap/shared';

const LOG_RETENTION_DAYS = parseInt(process.env.MASKING_LOG_RETENTION_DAYS || '180', 10);
const RAW_PAYLOAD_RETENTION_DAYS = parseInt(process.env.MASKING_RAW_PAYLOAD_RETENTION_DAYS || '30', 10);

/**
 * Masking session scheduler.
 * Runs every 60 seconds under a distributed lock (every replica registers
 * this worker; only one should tick):
 * 1. Moves completed bookings from 'active' -> 'grace'.
 * 2. Cancels live sessions whose booking reached a terminal state
 *    (cancelled/rejected/expired/unassigned_timeout) — safety net for any
 *    lifecycle path that missed the internal open/cancel calls.
 * 3. Closes expired sessions and cleans up Redis route/guard keys.
 * 4. Hourly PII retention purge for call logs.
 *
 * Each session error is isolated so one failure doesn't abort the loop.
 */
export function startMaskingScheduler(intervalMs = 60000): {
  interval: NodeJS.Timeout;
  stop: () => void;
} {
  let stopped = false;
  let kickoff: NodeJS.Timeout | null = null;
  let lastPurgeAt = 0;

  const tick = async () => {
    if (stopped) return;

    try {
      // 1. Move completed bookings to grace
      const gracedIds = await repo.moveCompletedBookingsToGrace();
      if (gracedIds.length > 0) {
        console.log(`[MASKING-SCHEDULER] Moved ${gracedIds.length} session(s) to grace`);
      }
    } catch (err: any) {
      console.error(`[MASKING-SCHEDULER] Grace transition error: ${err.message}`);
    }

    try {
      // 2. Terminal bookings must not keep a callable session
      const cancelled = await repo.cancelSessionsForTerminalBookings();
      if (cancelled.length > 0) {
        console.log(`[MASKING-SCHEDULER] Cancelled ${cancelled.length} session(s) for terminal bookings`);
        // Bulk SQL bypasses the service, so stamp cooling on the freed numbers here
        for (const c of cancelled) {
          if (c.virtual_number_id) {
            try {
              await repo.releaseVirtualNumber(c.virtual_number_id);
            } catch (relErr: any) {
              console.error(`[MASKING-SCHEDULER] Release cooling error for number ${c.virtual_number_id}: ${relErr.message}`);
            }
          }
        }
      }
    } catch (err: any) {
      console.error(`[MASKING-SCHEDULER] Terminal cancellation error: ${err.message}`);
    }

    try {
      // 3. Find and close expired sessions (status update + cache invalidation)
      const expired = await repo.findExpiredSessions();
      for (const session of expired) {
        try {
          await maskingService.closeSession(session, 'closed');
          console.log(`[MASKING-SCHEDULER] Closed expired session ${session.id} (booking ${session.booking_id})`);
        } catch (sessionErr: any) {
          console.error(`[MASKING-SCHEDULER] Error closing session ${session.id}: ${sessionErr.message}`);
        }
      }
    } catch (err: any) {
      console.error(`[MASKING-SCHEDULER] Expired session scan error: ${err.message}`);
    }

    try {
      // 4. Hourly retention purge: strip vendor payloads, then drop old rows
      if (Date.now() - lastPurgeAt >= 60 * 60 * 1000) {
        lastPurgeAt = Date.now();
        const { purged, stripped } = await repo.purgeCallLogs(LOG_RETENTION_DAYS, RAW_PAYLOAD_RETENTION_DAYS);
        if (purged > 0 || stripped > 0) {
          console.log(`[MASKING-SCHEDULER] Retention purge: ${purged} call log(s) deleted, ${stripped} payload(s) stripped`);
        }
      }
    } catch (err: any) {
      console.error(`[MASKING-SCHEDULER] Retention purge error: ${err.message}`);
    }
  };

  const guardedTick = async () => {
    try {
      // Non-blocking: if another replica holds the lock, skip this tick
      await withLock(redis, { key: 'masking:scheduler', ttlMs: Math.max(intervalMs * 2, 60000), retries: 0 }, tick);
    } catch (err: any) {
      // Lock contention / Redis outage is expected occasionally — not an error flood
      if (!String(err.message).startsWith('CONCURRENCY CONFLICT')) {
        console.error(`[MASKING-SCHEDULER] Tick error: ${err.message}`);
      }
    }
  };

  // Initial delay 10s so the database connection stabilizes (cleared on stop)
  kickoff = setTimeout(() => {
    kickoff = null;
    void guardedTick();
  }, 10000);
  const interval = setInterval(guardedTick, intervalMs);
  console.log(`[MASKING-SCHEDULER] Periodic masking worker registered (${intervalMs / 1000}s interval)`);

  return {
    interval,
    stop: () => {
      stopped = true;
      if (kickoff) clearTimeout(kickoff);
      clearInterval(interval);
    },
  };
}

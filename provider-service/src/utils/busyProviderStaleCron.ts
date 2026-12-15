/**
 * Busy-provider tracking-staleness sweep.
 *
 * A partner who is ON A JOB (is_busy = TRUE) and stops sending location is a
 * different problem from an idle partner going quiet:
 *
 *   - The idle sweeps (locationCleanupCron, reconciliationWorker) deliberately
 *     skip busy partners so they can never silently drop an assignment.
 *   - That leaves a gap: a busy partner whose GPS has gone dark is invisible.
 *     The customer is waiting, the marker is frozen, and nobody is told.
 *
 * This sweep closes that gap WITHOUT touching the assignment.
 *
 * ── Two distinct failures, not one ────────────────────────────────────────
 *
 * "Cannot be located" has two very different causes, and they need different
 * operator responses:
 *
 *   silent — no position AND no heartbeat. The app is gone: killed by the OS,
 *            crashed, or out of network. Nobody can reach the partner through
 *            the app. This is the urgent one.
 *
 *   no_gps — no position, but the app is still heartbeating with
 *            `gps: weak | off`. The partner is alive and reachable; their
 *            device simply cannot see satellites (basement, tunnel, GPS off).
 *            Calling them will work.
 *
 * Both raise `tracking_stale`, but they carry different `tracking_stale_reason`
 * values so the admin view and the alert can tell them apart.
 *
 * ── One alert per episode ─────────────────────────────────────────────────
 *
 * An episode is a continuous period during which the partner cannot be located.
 * The sweep runs every minute, so without care it would alert 60 times an hour
 * for a single blackout. It alerts only when:
 *
 *   1. A NEW episode starts (`tracking_stale` was FALSE), or
 *   2. The episode ESCALATES from `no_gps` to `silent`.
 *
 * A de-escalation (`silent` -> `no_gps`) updates the label and notifies the
 * admin map, but does not raise another alert: the operator has already been
 * told about this episode. `tracking_stale_since` is preserved across reason
 * changes so the episode start time is never lost.
 *
 * This sweep never changes `is_online`, `availability_status`, `is_busy`, or the
 * booking's `provider_id`. The job stays assigned — an operator decides.
 *
 * The flag is cleared in two places:
 *   - locationGateway.ts / locationController.ts, when a real GPS fix arrives.
 *   - here, when the partner is no longer busy (the job ended).
 */
import { getDb } from '../config/db';
import { emitProviderTrackingStale } from '../services/socketService';
import { sendAdminNotification } from '../utils/internalApi';

/** Fallback when provider.dispatch_settings has no busyStaleMinutes. */
const DEFAULT_BUSY_STALE_MINUTES = 3;

/** Statuses that mean the partner is still working the job. */
const ACTIVE_JOB_STATUSES = [
  'accepted', 'assigned', 'on_the_way', 'arrived', 'reached', 'in_progress',
];

export type TrackingStaleReason = 'silent' | 'no_gps';

/**
 * `silent` is strictly worse than `no_gps`: the partner cannot be reached at
 * all, rather than merely being unable to position themselves. Only an
 * increase in severity raises a new alert.
 */
const SEVERITY: Record<TrackingStaleReason, number> = { no_gps: 1, silent: 2 };

/** Anything not in SEVERITY (including NULL) sorts below both reasons. */
const severityOf = (reason: string | null | undefined): number =>
  (reason && SEVERITY[reason as TrackingStaleReason]) || 0;

export interface BusyStaleDeps {
  getDb: typeof getDb;
  emitProviderTrackingStale: typeof emitProviderTrackingStale;
  sendAdminNotification: typeof sendAdminNotification;
}

const DEFAULT_DEPS: BusyStaleDeps = {
  getDb,
  emitProviderTrackingStale,
  sendAdminNotification,
};

/** One provider the sweep reclassified this tick. */
interface Reclassified {
  id: string;
  user_id: string;
  provider_code: string | null;
  live_location_updated_at: Date | null;
  last_active_at: Date | null;
  tracking_stale_since: Date | null;
  reason: TrackingStaleReason;
  /**
   * Column names as `RETURNING` emits them. These are snake_case because the
   * CTE columns are aliased in the query; reading `wasStale` / `oldReason`
   * here would silently yield undefined and make every tick look like a new
   * episode, which is exactly the alert storm this sweep exists to avoid.
   */
  was_stale: boolean;
  old_reason: string | null;
}

export const runBusyProviderStaleSweep = async (
  deps: Partial<BusyStaleDeps> = {},
): Promise<void> => {
  const { getDb: db, emitProviderTrackingStale: emit, sendAdminNotification: notify } = {
    ...DEFAULT_DEPS,
    ...deps,
  };

  try {
    const pool = db();

    // ── Threshold (operator-tunable, same pattern as gpsStaleMinutes) ────
    let busyStaleMinutes = DEFAULT_BUSY_STALE_MINUTES;
    try {
      const cfgRes = await pool.query('SELECT settings FROM provider.dispatch_settings LIMIT 1');
      const cfg = cfgRes.rows[0]?.settings || {};
      if (typeof cfg.busyStaleMinutes === 'number' && cfg.busyStaleMinutes > 0) {
        busyStaleMinutes = cfg.busyStaleMinutes;
      }
    } catch (_) {
      // Settings table unavailable — keep the default.
    }

    // ── 1. Clear the flag where it no longer applies ─────────────────────
    // Either the partner is no longer busy (job finished / reassigned) or
    // they have started sending location again.
    const clearedRes = await pool.query(
      `UPDATE provider.providers
          SET tracking_stale = FALSE,
              tracking_stale_since = NULL,
              tracking_stale_reason = NULL
        WHERE tracking_stale = TRUE
          AND (
                is_busy = FALSE
                OR deleted_at IS NOT NULL
                OR live_location_updated_at > NOW() - (INTERVAL '1 minute' * $1)
              )
        RETURNING id`,
      [busyStaleMinutes]
    );

    for (const row of clearedRes.rows) {
      emit({ provider_id: String(row.id), recovered: true });
    }

    // ── 2. Classify every busy provider whose position has gone dark ─────
    // `desired` is the reason that applies RIGHT NOW. A provider already
    // flagged keeps `tracking_stale_since`; only the reason is recomputed, so
    // an escalation never resets the episode clock.
    const staleRes = await pool.query(
      `WITH current AS (
         SELECT id,
                tracking_stale        AS was_stale,
                tracking_stale_reason AS old_reason,
                CASE
                  WHEN last_active_at IS NULL
                    OR last_active_at < NOW() - (INTERVAL '1 minute' * $1)
                  THEN 'silent'
                  ELSE 'no_gps'
                END AS desired
           FROM provider.providers
          WHERE is_busy = TRUE
            AND deleted_at IS NULL
            AND (
                  live_location_updated_at IS NULL
                  OR live_location_updated_at < NOW() - (INTERVAL '1 minute' * $1)
                )
       )
       UPDATE provider.providers p
          SET tracking_stale = TRUE,
              tracking_stale_reason = c.desired,
              tracking_stale_since = CASE
                                       WHEN c.was_stale THEN p.tracking_stale_since
                                       ELSE NOW()
                                     END
         FROM current c
        WHERE p.id = c.id
          AND (
                c.was_stale = FALSE
                OR p.tracking_stale_reason IS DISTINCT FROM c.desired
              )
       RETURNING p.id, p.user_id, p.provider_code, p.live_location_updated_at,
                 p.last_active_at, p.tracking_stale_since,
                 p.tracking_stale_reason AS reason,
                 c.was_stale, c.old_reason`,
      [busyStaleMinutes]
    );

    if (staleRes.rows.length === 0) return;

    const reclassified: Reclassified[] = staleRes.rows;
    const alerting = reclassified.filter(
      (row) => !row.was_stale || severityOf(row.reason) > severityOf(row.old_reason),
    );

    if (alerting.length === 0) {
      // De-escalation only (silent -> no_gps): relabel, do not re-alert.
      console.log(
        `[BUSY-STALE] ${reclassified.length} on-job provider(s) reclassified without a new alert ` +
        `(de-escalation only).`
      );
    } else {
      console.log(
        `[BUSY-STALE] ${alerting.length} on-job provider(s) newly unlocatable ` +
        `(${alerting.filter(r => r.reason === 'silent').length} silent, ` +
        `${alerting.filter(r => r.reason === 'no_gps').length} no-GPS) ` +
        `after >${busyStaleMinutes} min. Marked Stale on admin; assignments untouched.`
      );
    }

    // ── 3. Notify admin (socket for every change, alert only per episode) ─
    for (const row of reclassified) {
      const providerId = String(row.id);
      const shouldAlert = !row.was_stale || severityOf(row.reason) > severityOf(row.old_reason);

      // Resolve the booking this partner is on, so the alert names it.
      let bookingId: string | undefined;
      try {
        const bRes = await pool.query(
          `SELECT booking_id FROM booking.bookings
            WHERE provider_id = public.try_uuid($1)
              AND status = ANY($2)
              AND deleted_at IS NULL
            ORDER BY updated_at DESC
            LIMIT 1`,
          [row.user_id, ACTIVE_JOB_STATUSES]
        );
        bookingId = bRes.rows[0]?.booking_id || undefined;
      } catch (_) {
        // Booking schema not reachable from this service — alert without it.
      }

      emit({
        provider_id: providerId,
        reason: row.reason,
        staleSince: row.tracking_stale_since,
        lastLocationAt: row.live_location_updated_at ?? null,
        lastActiveAt: row.last_active_at ?? null,
        booking_id: bookingId,
      });

      if (!shouldAlert) continue;

      const label = row.provider_code || providerId.slice(-6);
      const bookingSuffix = bookingId ? ` (booking ${bookingId})` : '';
      const isSilent = row.reason === 'silent';

      notify(
        isSilent ? 'Partner Unreachable On Job' : 'Partner Has No GPS Fix On Job',
        isSilent
          ? `Partner ${label} has sent neither a location nor a heartbeat for over ` +
            `${busyStaleMinutes} minutes while on an active job${bookingSuffix}. ` +
            `The app appears to be offline. The job remains assigned — please contact the partner.`
          : `Partner ${label} has not reported a usable location for over ` +
            `${busyStaleMinutes} minutes while on an active job${bookingSuffix}, but their app is ` +
            `still connected and reporting no GPS fix. The job remains assigned — the partner is ` +
            `reachable, their device just cannot see satellites.`,
        'tracking_alert',
        {
          provider_id: providerId,
          booking_id: bookingId,
          reason: row.reason,
          stale_since: row.tracking_stale_since,
          last_location_at: row.live_location_updated_at,
          last_active_at: row.last_active_at,
          busy_stale_minutes: busyStaleMinutes,
        }
      ).catch(() => {});
    }
  } catch (error: any) {
    console.error('[BUSY-STALE] sweep failed:', error?.message || error);
  }
};

export const startBusyProviderStaleCron = (intervalMs: number = 60000): NodeJS.Timeout => {
  console.log(`[BUSY-STALE] 🔍 Busy-provider stale sweep started (every ${intervalMs / 1000}s)`);
  return setInterval(() => { void runBusyProviderStaleSweep(); }, intervalMs);
};

/**
 * Location Gateway — Socket.IO handler for provider location updates.
 *
 * Sits between the raw socket event and the shared persistence layer.
 * Responsibilities:
 *
 *   1. Reject updates from offline or blocked/suspended providers.
 *   2. Rate-limit via shared locationRateLimiter (800 ms default, shared
 *      with the REST endpoint so transports cannot bypass each other).
 *   3. Validate coordinates (delegates to locationValidation.ts — the same
 *      function the REST endpoint uses).
 *   4. Reject out-of-order updates via a monotonic sequence number.
 *   5. Reject GPS fixes older than LOCATION_MAX_AGE_MS (default 10 s).
 *   6. Persist live position; write provider_location_history at most once
 *      per LOCATION_HISTORY_THROTTLE_MS (default 60 s).
 *   7. Resolve the provider's active booking from PostgreSQL, never from the
 *      client message.
 *
 * Location updates NEVER set is_online — only the availability API does.
 * No Redis cache yet — the authoritative position lives in
 * `provider.providers.live_location` (PostGIS).
 */
import { Socket } from 'socket.io';
import { ProviderRepository } from '../repositories/providerRepository';
import { emitProviderLocationChanged, type SocketUser } from './socketService';
import { validateLocationUpdate } from '../utils/locationValidation';
import { checkRateLimit, shouldWriteHistory, checkAgeOk, clearProviderRateState, _resetSharedRateState } from '../utils/locationRateLimiter';
import { getDb } from '../config/db';

// ── Per-socket in-memory guards ───────────────────────────────────────────────
//
// Rate-limit and history-throttle state live in the shared locationRateLimiter
// module so that REST and socket updates are limited together per provider.
// Only the sequence ordering map is socket-specific (it tracks per-socket
// monotonic seq numbers and is cleared on disconnect).

/** Last accepted sequence number per socket (ordering guard). */
const lastSeq = new Map<string, number>();

// ── Sequence ordering ─────────────────────────────────────────────────────────

/**
 * Returns true when the sequence is acceptable (first in session, or strictly
 * newer than the last accepted). Updates the tracked value on acceptance.
 *
 * A missing seq (undefined / null / NaN) is always accepted — the client may
 * not support sequencing yet.
 */
export function checkSequence(socketId: string, seq: unknown): boolean {
  if (seq === undefined || seq === null || isNaN(Number(seq))) return true;
  const n = Number(seq);
  const prev = lastSeq.get(socketId);
  if (prev !== undefined && n <= prev) return false;
  lastSeq.set(socketId, n);
  return true;
}

// ── Cleanup ───────────────────────────────────────────────────────────────────

/** Remove per-socket sequence state on disconnect. */
export function clearSocketState(socketId: string): void {
  lastSeq.delete(socketId);
}

/** Remove all state for a provider (e.g., on explicit offline). */
export function clearProviderState(providerId: string): void {
  clearProviderRateState(providerId);
}

// ── Active-booking lookup ─────────────────────────────────────────────────────

const ACTIVE_JOB_STATUSES = [
  'accepted', 'assigned', 'on_the_way', 'arrived', 'reached', 'in_progress',
];

async function findActiveBookingForProvider(providerUserId: string): Promise<string | undefined> {
  try {
    const res = await resolveDb().query(
      `SELECT booking_id FROM booking.bookings
       WHERE provider_id = public.try_uuid($1)
         AND status = ANY($2)
         AND deleted_at IS NULL
       ORDER BY updated_at DESC
       LIMIT 1`,
      [providerUserId, ACTIVE_JOB_STATUSES]
    );
    return res.rows[0]?.booking_id || undefined;
  } catch {
    return undefined;
  }
}

// ── Socket handler ────────────────────────────────────────────────────────────

/**
 * Register the `updateLocation` handler on a connected provider socket.
 *
 * Called from `socketService.ts` inside `io.on('connection', ...)` — only
 * runs for sockets whose JWT role is `'provider'`.
 */
export function registerLocationHandler(socket: Socket, user: SocketUser): void {
  socket.on('updateLocation', async (data: Record<string, unknown>, ack?: (res: any) => void) => {
    const respond = (payload: any) => { if (typeof ack === 'function') ack(payload); };

    // ── 1. Provider profile ───────────────────────────────────────────────
    const provider = await ProviderRepository.findByUserId(user._id);
    if (!provider) {
      respond({ ok: false, code: 'NO_PROVIDER_PROFILE', message: 'Provider profile not found' });
      return;
    }

    // ── 1b. Reject offline / blocked / suspended providers ────────────────
    if (provider.availability_status === 'offline') {
      socket.emit('location:rejected', { code: 'PROVIDER_OFFLINE', message: 'Provider is offline' });
      respond({ ok: false, code: 'PROVIDER_OFFLINE', message: 'Provider is offline' });
      return;
    }
    if (provider.status === 'blocked' || provider.status === 'suspended') {
      socket.emit('location:rejected', { code: 'PROVIDER_BLOCKED', message: 'Provider account is not active' });
      respond({ ok: false, code: 'PROVIDER_BLOCKED', message: 'Provider account is not active' });
      return;
    }

    // ── 2. Rate limit (shared with REST) ──────────────────────────────────
    if (!checkRateLimit(provider.id)) {
      respond({ ok: false, code: 'RATE_LIMITED', message: 'Location updates too frequent' });
      return;
    }

    // ── 3. Shared validation (same function as REST) ──────────────────────
    const result = validateLocationUpdate(data as any);
    if (!result.ok) {
      respond({ ok: false, code: result.error.code, message: result.error.message });
      return;
    }
    const { lat, lng, accuracy, speed, heading, heartbeatOnly, gps } = result.data;

    // ── 4. Sequence ordering ──────────────────────────────────────────────
    if (!checkSequence(socket.id, data?.seq)) {
      respond({ ok: false, code: 'OUT_OF_ORDER', message: 'Sequence number is not newer' });
      return;
    }

    // ── 4b. GPS age guard ─────────────────────────────────────────────────
    // A heartbeat-only payload carries no fix, so there is no age to check.
    if (!heartbeatOnly && !checkAgeOk(data?.ageMs)) {
      socket.emit('location:rejected', { code: 'STALE_GPS', message: 'GPS fix is too old' });
      respond({ ok: false, code: 'STALE_GPS', message: 'GPS fix is too old' });
      return;
    }

    const currentStatus: 'idle' | 'on_job' | 'offline' = provider.is_busy ? 'on_job' : 'idle';

    // ── 5a. Heartbeat-only (gps: weak | off) ─────────────────────────────
    // The device is alive but cannot position itself. Refresh liveness only —
    // never move the marker, never write history, never clear the stale flag.
    if (heartbeatOnly) {
      await resolveDb().query(
        `UPDATE provider.providers
         SET last_active_at = NOW(), updated_at = NOW()
         WHERE id = $1`,
        [provider.id]
      );
      respond({ ok: true, receivedAt: Date.now(), heartbeat: true, gps });
      return;
    }

    // ── 5b. Persist live position ─────────────────────────────────────────
    await ProviderRepository.updateLocation(provider.id, lat as number, lng as number);
    // NOTE: is_online is NOT touched here — only the availability API manages it.
    // tracking_stale IS cleared: a real fix proves the partner can see itself.
    await resolveDb().query(
      `UPDATE provider.providers
       SET updated_at = NOW(),
           last_active_at = NOW(),
           tracking_stale = FALSE,
           tracking_stale_since = NULL,
           tracking_stale_reason = NULL
       WHERE id = $1`,
      [provider.id]
    );

    // ── 6. History (throttled to 1/min) ───────────────────────────────────
    if (shouldWriteHistory(provider.id)) {
      try {
        await resolveDb().query(
          `INSERT INTO provider.provider_location_history
             (provider_id, latitude, longitude, location, recorded_at)
           VALUES ($1, $2, $3, ST_SetSRID(ST_MakePoint($4, $2), 4326)::geography, NOW())`,
          [provider.id, lat, lng, lng]
        );
      } catch (err: any) {
        console.warn('[locationGateway] history insert failed:', err?.message || err);
      }
    }

    // ── 7. Active booking from DB (never from the message) ────────────────
    const activeBookingId = await findActiveBookingForProvider(user._id);

    // ── 8. Broadcast delta ────────────────────────────────────────────────
    emitProviderLocationChanged({
      provider_id: provider.id,
      name: user.name || 'Provider',
      coordinates: [lng as number, lat as number],
      heading,
      speed: speed ?? 0,
      accuracy,
      currentStatus,
      lastUpdatedAt: new Date(),
      booking_id: activeBookingId,
    });

    respond({ ok: true, receivedAt: Date.now() });
  });
}

// ── Test helpers ──────────────────────────────────────────────────────────────

/** Reset all in-memory state (gateway + shared rate limiter). For tests only. */
export function _resetAllState(): void {
  lastSeq.clear();
  _resetSharedRateState();
}

/**
 * Override the DB accessor for tests. Pass `null` to restore the real `getDb`.
 * This avoids module-level mocking — the handler calls `_dbOverride()`
 * instead of `getDb()` when an override is installed.
 */
let _dbFn: (() => any) | null = null;
export function _dbOverride(fn: (() => any) | null): void {
  _dbFn = fn;
}

/** Internal: returns the override or the real getDb. */
const resolveDb = () => (_dbFn ? _dbFn() : getDb());

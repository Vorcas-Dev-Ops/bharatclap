/**
 * Shared location rate-limiter and history throttle.
 *
 * Used by BOTH the Socket.IO handler (locationGateway.ts) and the REST
 * endpoint (locationController.ts) so that a provider cannot bypass the
 * per-provider limit by alternating transports.
 *
 * All maps are process-local. In a multi-instance deployment each instance
 * tracks its own state; because a provider's socket always connects to one
 * instance, per-instance rate-limit state is correct for socket updates.
 * REST calls that hit a different instance have an independent limiter —
 * this is acceptable because REST is the fallback transport and fires at
 * most once per heartbeat interval (30 s), well above the 800 ms floor.
 */

// ── Tunables ──────────────────────────────────────────────────────────────────

/** Minimum interval between accepted updates per provider (ms). */
const LOCATION_RATE_LIMIT_MS = Number(process.env.LOCATION_RATE_LIMIT_MS) || 800;

/** History rows are written at most once per this interval (ms). */
const LOCATION_HISTORY_THROTTLE_MS = Number(process.env.LOCATION_HISTORY_THROTTLE_MS) || 60_000;

/** Maximum GPS fix age the server will accept (ms). */
const LOCATION_MAX_AGE_MS = Number(process.env.LOCATION_MAX_AGE_MS) || 10_000;

// ── Per-provider in-memory state ──────────────────────────────────────────────

/** Last accepted update timestamp per provider (rate limit). */
const lastUpdateAt = new Map<string, number>();

/** Last history-write timestamp per provider (throttle). */
const lastHistoryWriteAt = new Map<string, number>();

// ── Rate limit ────────────────────────────────────────────────────────────────

/**
 * Returns `true` when the provider may send another location update.
 * Records the current timestamp on acceptance.
 */
export function checkRateLimit(providerId: string): boolean {
  const now = Date.now();
  const last = lastUpdateAt.get(providerId) || 0;
  if (now - last < LOCATION_RATE_LIMIT_MS) return false;
  lastUpdateAt.set(providerId, now);
  return true;
}

// ── History throttle ──────────────────────────────────────────────────────────

/** Returns `true` when a history row should be written (at most 1/min). */
export function shouldWriteHistory(providerId: string): boolean {
  const now = Date.now();
  const last = lastHistoryWriteAt.get(providerId) || 0;
  if (now - last < LOCATION_HISTORY_THROTTLE_MS) return false;
  lastHistoryWriteAt.set(providerId, now);
  return true;
}

// ── GPS age guard ─────────────────────────────────────────────────────────────

/**
 * Returns `true` when the GPS fix is fresh enough to accept.
 * A missing `ageMs` (undefined / null / NaN) is accepted for backward
 * compatibility — older clients may not report fix age yet.
 */
export function checkAgeOk(ageMs: unknown): boolean {
  if (ageMs === undefined || ageMs === null || isNaN(Number(ageMs))) return true;
  return Number(ageMs) <= LOCATION_MAX_AGE_MS;
}

// ── Cleanup ───────────────────────────────────────────────────────────────────

/** Remove all rate-limit and history state for a provider. */
export function clearProviderRateState(providerId: string): void {
  lastUpdateAt.delete(providerId);
  lastHistoryWriteAt.delete(providerId);
}

/** Reset ALL shared state. For tests only. */
export function _resetSharedRateState(): void {
  lastUpdateAt.clear();
  lastHistoryWriteAt.clear();
}

/** Exposed for tests that need the raw constant. */
export const _RATE_LIMIT_MS = LOCATION_RATE_LIMIT_MS;
export const _HISTORY_THROTTLE_MS = LOCATION_HISTORY_THROTTLE_MS;
export const _MAX_AGE_MS = LOCATION_MAX_AGE_MS;

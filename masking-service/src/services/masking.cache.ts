import redis from '../config/redis';
import { Route, SessionGuard } from '../types/masking.types';

export const routeCacheKey = (virtualNumber: string, callerPhone: string) =>
  `masking:route:${virtualNumber}:${callerPhone}`;

export const sessionGuardKey = (sessionId: string) =>
  `masking:session-guard:${sessionId}`;

export const c2cRateLimitKey = (sessionId: string, userId: string) =>
  `masking:c2c:${sessionId}:${userId}`;

// Atomic INCR + first-hit EXPIRE (MULTI alone is not atomic in RESP2; Lua is)
const INCR_WITH_TTL_SCRIPT = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return current`;

const DECR_SCRIPT = `local current = redis.call('DECR', KEYS[1]) if current < 0 then redis.call('DEL', KEYS[1]) end return current`;

export async function setCachedRoute(
  virtualNumber: string,
  callerPhone: string,
  route: Route,
  ttlSeconds: number
): Promise<void> {
  if (ttlSeconds <= 0) return;
  try {
    await redis.set(routeCacheKey(virtualNumber, callerPhone), JSON.stringify(route), 'EX', ttlSeconds);
  } catch (err: any) {
    console.error('[MASKING-CACHE] Failed to set route cache:', err.message);
  }
}

export async function getCachedRoute(
  virtualNumber: string,
  callerPhone: string
): Promise<Route | null> {
  try {
    const raw = await redis.get(routeCacheKey(virtualNumber, callerPhone));
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export async function deleteCachedRoute(virtualNumber: string, callerPhone: string): Promise<void> {
  try {
    await redis.del(routeCacheKey(virtualNumber, callerPhone));
  } catch {}
}

/** Cache TTL for a dial-in route: never outlive the session's valid_until (capped at 5 min) */
export function routeTtlSec(validUntil: Date | string, now = Date.now()): number {
  const remaining = Math.floor((new Date(validUntil).getTime() - now) / 1000);
  if (!Number.isFinite(remaining) || remaining <= 0) return 0;
  return Math.min(remaining, 300);
}

export async function setSessionGuard(
  sessionId: string,
  guard: SessionGuard,
  ttlSeconds: number = 30
): Promise<void> {
  try {
    await redis.set(sessionGuardKey(sessionId), JSON.stringify(guard), 'EX', Math.max(1, ttlSeconds));
  } catch (err: any) {
    console.error('[MASKING-CACHE] Failed to set session guard:', err.message);
  }
}

export async function getSessionGuard(sessionId: string): Promise<SessionGuard | null> {
  try {
    const raw = await redis.get(sessionGuardKey(sessionId));
    return raw ? (JSON.parse(raw) as SessionGuard) : null;
  } catch {
    return null;
  }
}

export async function deleteSessionGuard(sessionId: string): Promise<void> {
  try {
    await redis.del(sessionGuardKey(sessionId));
  } catch {}
}

export async function checkAndIncrementC2CRateLimit(
  sessionId: string,
  userId: string,
  maxPerHour: number = 6
): Promise<{ allowed: boolean; current: number }> {
  const key = c2cRateLimitKey(sessionId, userId);
  try {
    const current = Number(await (redis as any).eval(INCR_WITH_TTL_SCRIPT, 1, key, 3600));
    return { allowed: current <= maxPerHour, current };
  } catch (err: any) {
    // Redis unavailable must not 500 the call flow — fail open with a warning
    console.error('[MASKING-CACHE] Rate limit check unavailable, failing open:', err.message);
    return { allowed: true, current: 0 };
  }
}

/** Refund a rate-limit slot when the vendor call itself failed */
export async function decrementC2CRateLimit(sessionId: string, userId: string): Promise<void> {
  const key = c2cRateLimitKey(sessionId, userId);
  try {
    await (redis as any).eval(DECR_SCRIPT, 1, key);
  } catch {
    // best effort
  }
}

import { createClient } from 'redis';

const redisUrl = process.env.REDIS_URL || 'redis://127.0.0.1:6379';

/**
 * Redis client for the shared rate-limit counters.
 *
 * The client is created once, but liveness is re-checked on every use: a
 * client that was already dead at boot must not leave the service stuck on a
 * dead store for the rest of its life, and a client that dies later must not
 * take every request down with it.
 */
export const redisClient = createClient({
  url: redisUrl,
  // node-redis queues commands while it is disconnected and never rejects them,
  // so a dead Redis would hang every rate-limit check instead of letting the
  // store fail open.
  disableOfflineQueue: true,
});

redisClient.on('error', (err) => {
  console.error('[AUTH-REDIS] Redis client error:', err?.message || err);
});

redisClient.connect().catch(() => {
  console.warn('[AUTH-REDIS] Redis connection failed, rate limiting falls back to per-instance counters');
});

/** Per-request liveness probe. Never cached. */
export const isRedisHealthy = (): boolean => {
  try {
    return redisClient.isReady === true;
  } catch {
    return false;
  }
};
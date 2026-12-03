import { createRedisRateLimitStore } from '../utils/rateLimitStore';

export interface RedisRateLimitOptions {
  /** Unique key namespace. Two limiters must never share one. */
  name: string;
  windowMs: number;
  max: number;
  /** A node-redis or ioredis client. */
  client: any;
  /** Per-request liveness probe. */
  isHealthy?: () => boolean;
  /** Message returned when the limit is exceeded. */
  message?: string;
  /** Override the key derivation. */
  keyGenerator?: (req: any) => string;
}

/**
 * Normalize an IP address for use as a rate-limit key.
 *
 * An IPv6 host owns a /64 by default, so keying on the full address would let
 * one host rotate through its address space and reset the counter.
 */
const normalizeIp = (ip: string): string => {
  if (!ip) return 'unknown';
  if (ip.includes(':')) {
    const parts = ip.split(':');
    return `${parts.slice(0, 4).join(':')}::/64`;
  }
  return ip;
};

/**
 * Default key: the authenticated principal when there is one, the caller's
 * address otherwise. Place the limiter after the auth middleware so the
 * principal is already resolved.
 */
export const userOrIpKey = (req: any): string => {
  const userId = req?.user?._id || req?.user?.id || req?.user?.user_id;
  if (userId) return `u:${String(userId)}`;
  const ip = req?.ip || req?.socket?.remoteAddress || '';
  return `ip:${normalizeIp(String(ip))}`;
};

/**
 * A Redis-backed rate-limit middleware.
 *
 * This is deliberately dependency-free (no express-rate-limit) so a service
 * can adopt it without taking a new runtime dependency, and so the same
 * implementation is used everywhere the counters are shared.
 *
 * The counters live in Redis, so the limit is the same across every replica.
 * The store fails open: during a Redis outage the requests are allowed
 * through, because losing a counter for a few seconds is recoverable while an
 * endpoint that never answers is not.
 */
export const createRedisRateLimit = (options: RedisRateLimitOptions) => {
  const store = createRedisRateLimitStore({
    client: options.client,
    prefix: `rl:${options.name}:`,
    isHealthy: options.isHealthy,
    windowMs: options.windowMs,
  });
  const keyGenerator = options.keyGenerator ?? userOrIpKey;
  const limit = options.max;

  return async (req: any, res: any, next: any): Promise<void> => {
    let totalHits = 0;
    let resetTime: Date | undefined;

    try {
      const result = await store.increment(keyGenerator(req));
      totalHits = result.totalHits;
      resetTime = result.resetTime;
    } catch {
      // A store that cannot be reached must not block the request.
      totalHits = 0;
    }

    res.setHeader?.('RateLimit-Limit', String(limit));
    res.setHeader?.('RateLimit-Remaining', String(Math.max(0, limit - totalHits)));
    if (resetTime) {
      res.setHeader?.('RateLimit-Reset', String(Math.ceil(resetTime.getTime() / 1000)));
    }

    if (totalHits > limit) {
      if (resetTime) {
        const retryAfter = Math.max(1, Math.ceil((resetTime.getTime() - Date.now()) / 1000));
        res.setHeader?.('Retry-After', String(retryAfter));
      }
      res.status(429).json({
        success: false,
        code: 'RATE_LIMITED',
        message: options.message ?? 'Too many requests, please try again later',
      });
      return;
    }

    next();
  };
};
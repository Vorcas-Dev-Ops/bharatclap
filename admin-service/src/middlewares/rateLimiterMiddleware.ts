import { Request, Response, NextFunction } from 'express';

/**
 * Fixed-window limiter with bounded storage:
 * - keyed on the mounted route prefix (not full path) so ID-bearing URLs
 *   cannot create unbounded map entries
 * - lazily sweeps expired entries and hard-caps map size, fixing the
 *   previous unbounded-Map memory leak
 */
const requestCounts = new Map<string, { count: number; resetTime: number }>();
const MAX_TRACKED_KEYS = 50_000;
let lastSweep = Date.now();

function sweepExpired(now: number): void {
  for (const [key, record] of requestCounts) {
    if (record.resetTime <= now) requestCounts.delete(key);
  }
}

function limiterKey(req: Request): string {
  const base = (req as any).baseUrl || req.route?.path || req.path.split('/').slice(0, 4).join('/') || req.path;
  return `${base}:${req.ip || '127.0.0.1'}`;
}

export const createRateLimiter = (maxRequests: number = 60, windowMs: number = 60000) => {
  return (req: Request, res: Response, next: NextFunction): void => {
    const key = limiterKey(req);
    const now = Date.now();

    // Amortized cleanup instead of an interval timer
    if (now - lastSweep > windowMs) {
      sweepExpired(now);
      lastSweep = now;
    }
    if (requestCounts.size >= MAX_TRACKED_KEYS && !requestCounts.has(key)) {
      sweepExpired(now);
      if (requestCounts.size >= MAX_TRACKED_KEYS) {
        // Still full of live windows — drop the oldest-expiring entry
        const oldest = requestCounts.keys().next();
        if (!oldest.done) requestCounts.delete(oldest.value);
      }
    }

    const record = requestCounts.get(key) || { count: 0, resetTime: now + windowMs };

    if (now > record.resetTime) {
      record.count = 1;
      record.resetTime = now + windowMs;
    } else {
      record.count += 1;
    }

    requestCounts.set(key, record);

    res.setHeader('X-RateLimit-Limit', maxRequests);
    res.setHeader('X-RateLimit-Remaining', Math.max(0, maxRequests - record.count));

    if (record.count > maxRequests) {
      res.status(429).json({
        success: false,
        message: 'Too many requests, please try again later',
        errorCode: 'TOO_MANY_REQUESTS',
        correlationId: (req as any).correlationId,
        timestamp: new Date().toISOString(),
      });
      return;
    }

    next();
  };
};

export const RateLimiters = {
  reports: createRateLimiter(10, 60000),      // 10 requests per minute
  search: createRateLimiter(100, 60000),      // 100 requests per minute
  settings: createRateLimiter(20, 60000),     // 20 requests per minute
  mutations: createRateLimiter(30, 60000),    // 30 writes per minute per admin
  general: createRateLimiter(120, 60000),     // 120 requests per minute
};

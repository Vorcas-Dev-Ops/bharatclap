import Redis from 'ioredis';

const redisUrl = process.env.REDIS_URL || 'redis://127.0.0.1:6379';

// Same posture as booking-service: the dial-in webhook must never queue
// commands behind a dead Redis — short connect timeout, single retry per
// request, and callers degrade to PostgreSQL instead of hanging.
const redis = new Redis(redisUrl, {
  enableOfflineQueue: false,
  connectTimeout: 2000,
  maxRetriesPerRequest: 1,
  retryStrategy(times) {
    // Returning null permanently stops ioredis from reconnecting. A single
    // Redis outage would then leave the cache cold until the process was
    // restarted. Keep retrying with a capped, growing delay instead.
    return Math.min(times * 200, 2000);
  }
});

redis.on('connect', () => {
  console.log('[MASKING-SERVICE] Redis connected');
});

redis.on('error', (err) => {
  console.error('[MASKING-SERVICE] Redis connection error:', err);
});

export default redis;

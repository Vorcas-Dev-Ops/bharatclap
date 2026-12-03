import { createRedisRateLimit } from '@bharatclap/shared';
import redis from '../config/redis';

const isProd = process.env.NODE_ENV === 'production';

const FIFTEEN_MINUTES = 15 * 60 * 1000;

/**
 * Rate limiters for the masking service.
 *
 * The service had none of its own. The gateway's global limiter counts per
 * address, so it cannot separate a customer hammering "click to call" from a
 * telephony provider delivering call webhooks. The counters here live in
 * Redis, so the limit is the same on every replica.
 */
const buildLimiter = (name: string, prodMax: number, devMax: number, message: string) =>
  createRedisRateLimit({
    name: `masking:${name}`,
    windowMs: FIFTEEN_MINUTES,
    max: isProd ? prodMax : devMax,
    client: redis,
    isHealthy: () => redis.status === 'ready',
    message,
  });

/**
 * Click to call: one customer can dial a masked number, and the gateway
 * dials out on their behalf. The limit is keyed on the customer.
 */
export const clickToCallLimiter = buildLimiter(
  'click-to-call',
  60,
  2000,
  'Too many call requests, please try again later'
);

/**
 * Telephony webhooks. The provider delivers these from its own addresses, so
 * the limit is deliberately generous -- it exists to stop a flood, not to
 * ration the provider.
 */
export const telephonyWebhookLimiter = buildLimiter(
  'telephony-webhook',
  1200,
  5000,
  'Too many webhook calls, please try again later'
);
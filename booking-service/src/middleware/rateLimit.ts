import { createRedisRateLimit } from '@bharatclap/shared';
import redis from '../config/redis';

const isProd = process.env.NODE_ENV === 'production';

const FIFTEEN_MINUTES = 15 * 60 * 1000;

/**
 * Rate limiters for the booking service.
 *
 * The service had none: every limit was enforced by the api-gateway's global
 * limiter, which counts per address and therefore cannot tell one customer
 * from another. The counters here live in Redis, so the limit is the same on
 * every replica and is keyed on the authenticated customer where there is one.
 */
const buildLimiter = (name: string, prodMax: number, devMax: number, message: string) =>
  createRedisRateLimit({
    name: `booking:${name}`,
    windowMs: FIFTEEN_MINUTES,
    max: isProd ? prodMax : devMax,
    client: redis,
    isHealthy: () => redis.status === 'ready',
    message,
  });

/** Booking creation writes a booking, its financial snapshot and its events. */
export const bookingCreateLimiter = buildLimiter(
  'create',
  30,
  2000,
  'Too many booking requests, please try again later'
);

/** OTP verification and resend for the service start/end gates. */
export const bookingOtpLimiter = buildLimiter(
  'otp',
  20,
  2000,
  'Too many verification attempts, please try again later'
);

/** Unauthenticated availability lookups. */
export const availabilityLimiter = buildLimiter(
  'availability',
  120,
  5000,
  'Too many availability checks, please try again later'
);

/** Amendment requests (extend, additional work, scope change, reschedule). */
export const amendmentLimiter = buildLimiter(
  'amendment',
  60,
  2000,
  'Too many change requests, please try again later'
);
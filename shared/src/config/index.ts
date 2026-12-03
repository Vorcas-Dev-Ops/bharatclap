import dotenv from 'dotenv';
import path from 'path';
import { DEV_DEFAULT_ENCRYPTION_KEY } from './envValidator';

// Load service-local .env first, then fallback to workspace root .env
dotenv.config();
dotenv.config({ path: path.resolve(process.cwd(), '../.env') });
dotenv.config({ path: path.resolve(__dirname, '../../../.env') });

// `production` and `staging` are the environments that must not inherit any
// development fallback. Everything else (development, test) keeps the local
// defaults so a developer needs no secrets to boot.
const isProdLike = process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'staging';

const requiredEnv = (key: string, defaultValue?: string): string => {
  const val = process.env[key] || defaultValue;
  if (!val) {
    console.error(`\n==================================================`);
    console.error(`FATAL: Missing required environment variable: ${key}`);
    console.error(`Please check your .env file or deployment secrets.`);
    console.error(`==================================================\n`);
    throw new Error(`FATAL: Missing required environment variable: ${key}`);
  }
  return val;
};

/**
 * Host and port of the Redis instance.
 *
 * BullMQ and the raw ioredis clients take host + port, not a URL, so the two
 * forms have to be reconciled. REDIS_HOST / REDIS_PORT win when they are set
 * (that is what the service-local .env files use); otherwise the pair is read
 * out of REDIS_URL. Without the URL fallback an environment that only
 * configures REDIS_URL - docker-compose does exactly that - silently gets
 * loopback, and every queue connection is refused inside the container.
 */
const redisEndpoint = (): { host: string; port: number } => {
  const fallback = { host: '127.0.0.1', port: 6379 };
  const url = process.env.REDIS_URL;
  if (!url) return fallback;
  try {
    const parsed = new URL(url);
    return {
      host: parsed.hostname || fallback.host,
      port: parsed.port ? Number(parsed.port) : fallback.port,
    };
  } catch {
    return fallback;
  }
};

export const config = {
  app: {
    env: process.env.NODE_ENV || 'development',
    isProd: process.env.NODE_ENV === 'production',
    port: Number(process.env.PORT) || 5000,
    serviceName: process.env.SERVICE_NAME || 'bharatclap-service',
    // A wildcard origin is an open CORS policy once credentials are allowed.
    // It is a development convenience only and must never be the production
    // default, so production has to name its origins explicitly.
    corsOrigins: (process.env.CORS_ORIGINS || (isProdLike ? '' : '*'))
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  },
  redis: {
    url: process.env.REDIS_URL || 'redis://127.0.0.1:6379',
    // Getters, not plain values: dotenv has to run first, and REDIS_HOST /
    // REDIS_PORT may be set after this module is evaluated.
    get host(): string {
      return process.env.REDIS_HOST || redisEndpoint().host;
    },
    get port(): number {
      return Number(process.env.REDIS_PORT) || redisEndpoint().port;
    }
  },
  jwt: {
    secret: requiredEnv('JWT_SECRET'),
    // ponytail: refreshSecret is only required by services issuing/rotating refresh tokens (auth-service)
    get refreshSecret(): string {
      return requiredEnv('JWT_REFRESH_SECRET');
    },
    expiresIn: process.env.JWT_EXPIRES_IN || '7d',
    refreshExpiresIn: process.env.JWT_REFRESH_EXPIRES_IN || '30d'
  },
  internal: {
    serviceKey: requiredEnv('INTERNAL_SERVICE_KEY')
  },
  encryption: {
    // The development key is public knowledge (it is in the source), so it may
    // only be used outside production. In production an unset ENCRYPTION_KEY
    // resolves to "no key" and the encryption helper fails closed; the
    // services that actually encrypt data list it as a production requirement.
    key: process.env.ENCRYPTION_KEY || (isProdLike ? '' : DEV_DEFAULT_ENCRYPTION_KEY)
  },
  msg91: {
    authKey: process.env.MSG91_AUTHKEY || '',
    templateId: process.env.MSG91_TEMPLATE_ID || ''
  },
  razorpay: {
    keyId: process.env.RAZORPAY_KEY_ID || '',
    keySecret: process.env.RAZORPAY_KEY_SECRET || '',
    webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET || ''
  }
};

export * from './envValidator';


import cors, { CorsOptions } from 'cors';
import { Logger } from '../logger/logger';

const isProd = process.env.NODE_ENV === 'production';

const DEV_ALLOWED_ORIGINS = [
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
];

const PROD_DEFAULT_ORIGINS = [
  'https://bharatclap.in',
  'https://www.bharatclap.in',
  'https://admin.bharatclap.in',
];

/**
 * Admin control plane must never reflect arbitrary origins with credentials
 * enabled — same explicit allowlist pattern as api-gateway.
 */
export const getCorsOptions = (): CorsOptions => {
  const envOrigins = process.env.CORS_ORIGINS
    ? process.env.CORS_ORIGINS.split(',')
        .map((o) => o.trim().replace(/\/$/, ''))
        .filter(Boolean)
    : [];

  const adminOrigin = process.env.ADMIN_URL
    ? [process.env.ADMIN_URL.trim().replace(/\/$/, '')]
    : [];

  const frontendOrigin = process.env.FRONTEND_URL
    ? [process.env.FRONTEND_URL.trim().replace(/\/$/, '')]
    : [];

  const baseOrigins = isProd ? PROD_DEFAULT_ORIGINS : [...PROD_DEFAULT_ORIGINS, ...DEV_ALLOWED_ORIGINS];

  const allowedOriginsSet = new Set([
    ...baseOrigins.map((o) => o.replace(/\/$/, '')),
    ...envOrigins,
    ...adminOrigin,
    ...frontendOrigin,
  ]);

  return {
    origin: (origin, callback) => {
      if (!origin) return callback(null, true);
      const cleanOrigin = origin.trim().replace(/\/$/, '');
      if (
        allowedOriginsSet.has(cleanOrigin) ||
        (!isProd && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(cleanOrigin))
      ) {
        return callback(null, true);
      }
      Logger.warn('CORS_REJECT', { origin, normalized: cleanOrigin });
      return callback(null, false);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'Cache-Control',
      'Pragma',
      'X-Requested-With',
      'Accept',
      'x-correlation-id',
      'x-idempotency-key',
      'X-Client',
    ],
  };
};

export const corsMiddleware = cors(getCorsOptions());

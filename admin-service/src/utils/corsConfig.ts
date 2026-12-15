// ponytail: the CORS mechanics live in @bharatclap/shared — this file keeps
// only the admin-service allowlist policy so the behaviour is unchanged.
import cors, { CorsOptions } from 'cors';
import {
  CORS_ALLOWED_HEADERS,
  CORS_METHODS,
  createOriginChecker,
  parseSingleOrigin,
  resolveAllowedOrigins,
} from '@bharatclap/shared';
import { Logger } from '../logger/logger';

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
  const allowedOrigins = resolveAllowedOrigins({
    prodOnly: PROD_DEFAULT_ORIGINS,
    devOnly: DEV_ALLOWED_ORIGINS,
    envList: process.env.CORS_ORIGINS,
    extra: [...parseSingleOrigin(process.env.ADMIN_URL), ...parseSingleOrigin(process.env.FRONTEND_URL)],
  });

  return {
    origin: createOriginChecker(allowedOrigins, {
      onReject: (origin, normalized) => Logger.warn('CORS_REJECT', { origin, normalized }),
    }),
    credentials: true,
    methods: CORS_METHODS,
    allowedHeaders: [
      ...CORS_ALLOWED_HEADERS.filter((header) => header !== 'x-internal-service-key'),
      'X-Client',
    ],
  };
};

export const corsMiddleware = cors(getCorsOptions());
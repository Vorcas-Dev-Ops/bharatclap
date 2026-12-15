// ponytail: the CORS mechanics live in @bharatclap/shared — this file keeps
// only the api-gateway allowlist policy so the behaviour is unchanged.
import cors, { CorsOptions } from 'cors';
import {
  CORS_ALLOWED_HEADERS,
  CORS_METHODS,
  createOriginChecker,
  isOriginAllowed,
  parseSingleOrigin,
  resolveAllowedOrigins,
} from '@bharatclap/shared';

const DEV_ALLOWED_ORIGINS = [
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:5000',
  'http://127.0.0.1:5000',
];

const PROD_DEFAULT_ORIGINS = [
  'https://bharatclap.in',
  'https://www.bharatclap.in',
  'https://admin.bharatclap.in',
  'https://partner.bharatclap.in',
];

/**
 * The set of browser origins this gateway answers to.
 *
 * Exported separately from `getCorsOptions` because the cookie-authentication
 * middleware has to recognise a legitimate application origin for the CSRF
 * check: a mutating request that arrives from one of these origins is a
 * first-party request, anything else is not.
 */
export const getAllowedOrigins = (): string[] =>
  resolveAllowedOrigins({
    prodOnly: PROD_DEFAULT_ORIGINS,
    devOnly: DEV_ALLOWED_ORIGINS,
    envList: process.env.CORS_ORIGINS,
    extra: [...parseSingleOrigin(process.env.FRONTEND_URL), ...parseSingleOrigin(process.env.ADMIN_URL)],
  });

/**
 * True when `origin` is an origin this application is served from.
 *
 * A browser sets the Origin header itself and a page on another site cannot
 * forge it, so a match is proof that the request came from the application.
 */
export const isAllowedOrigin = (origin?: string | null): boolean =>
  isOriginAllowed(origin, getAllowedOrigins());

export const getCorsOptions = (): CorsOptions => {
  const allowedOrigins = getAllowedOrigins();

  return {
    origin: createOriginChecker(allowedOrigins),
    credentials: true,
    methods: CORS_METHODS,
    allowedHeaders: [...CORS_ALLOWED_HEADERS, 'X-Client'],
  };
};

export const corsMiddleware = cors(getCorsOptions());
import express, { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import cors from 'cors';
import compression from 'compression';
import { createProxyMiddleware as rawCreateProxyMiddleware } from 'http-proxy-middleware';
import dotenv from 'dotenv';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { stripInternalHeaders } from './middleware/stripInternalHeaders';

// ---------------------------------------------------------------------------
// Proxying
// ---------------------------------------------------------------------------
//
// Two timeouts govern a proxied request and they are NOT interchangeable:
//
//   * `proxyTimeout` bounds the UPSTREAM leg. When it expires the gateway
//     aborts the upstream request and answers the caller itself.
//   * `timeout` is applied by http-proxy to the INBOUND client socket. When it
//     expires Node tears the connection down with no response at all.
//
// The gateway used to set both to 15000, so they raced. The inbound socket
// usually won: the caller got a dropped connection with no explanation, and
// the 503 the gateway then tried to write went into a socket that was already
// dead. The client socket timeout is now always longer than the upstream
// budget, so the gateway always gets to answer with a real error.
//
// The default upstream budget is below the browser client's own 15s axios
// timeout (frontend/config/api.ts) so the caller sees WHY the request failed
// instead of a bare "timeout of 15000ms exceeded".
const DEFAULT_UPSTREAM_TIMEOUT_MS = 12000;
const CLIENT_SOCKET_GRACE_MS = 5000;

// Failures where the upstream never received the request: the connection was
// refused or the host could not be reached, so nothing ran downstream and the
// caller may safely repeat the request. A timeout is deliberately NOT in this
// set -- the upstream may already have processed it.
const UNREACHABLE_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ECONNABORTED',
]);

const createProxyMiddleware = (options: any) => {
  const { pathFilter, target, proxyTimeout, timeout, on: routeOn, ...restOptions } = options;
  const filterFn = typeof pathFilter === 'string'
    ? (path: string) => path.startsWith(pathFilter)
    : pathFilter;

  const upstreamTimeoutMs = Number(proxyTimeout) > 0 ? Number(proxyTimeout) : DEFAULT_UPSTREAM_TIMEOUT_MS;
  // The inbound socket must outlive the upstream budget, otherwise the gateway
  // loses the race and the caller sees a dropped connection instead of the
  // reason the request failed.
  const clientSocketTimeoutMs = Math.max(Number(timeout) || 0, upstreamTimeoutMs) + CLIENT_SOCKET_GRACE_MS;

  // http-proxy reports the gateway's own timeout abort as ECONNRESET /
  // "socket hang up", which is indistinguishable from a genuine reset. The
  // aborted requests are tracked here so the two can be told apart.
  const timedOut = new WeakSet<object>();

  // The proxy is built ONCE per route, not once per request. Building it per
  // request meant a new http-proxy server (and a new 'close' listener on the
  // Express server) for every single call, which Node reports as a listener
  // leak and which never reuses an upstream connection.
  const proxy = rawCreateProxyMiddleware({
    pathFilter: filterFn,
    target,
    ...restOptions,
    timeout: clientSocketTimeoutMs,
    on: {
      ...(routeOn || {}),
      // The upstream budget is owned here rather than by http-proxy's own
      // `proxyTimeout`, so that a timeout can be recognised in `on.error`.
      proxyReq: (proxyReq: any, req: any) => {
        proxyReq.setTimeout(upstreamTimeoutMs, () => {
          timedOut.add(req);
          proxyReq.destroy();
        });
      },
      error: (err: any, req: any, res: any) => {
        const isTimeout =
          timedOut.has(req) || err?.code === 'ETIMEDOUT' || err?.code === 'ESOCKETTIMEDOUT';
        const isUnreachable = !isTimeout && UNREACHABLE_ERROR_CODES.has(err?.code);

        const status = isTimeout ? 504 : isUnreachable ? 503 : 502;
        const errorCode = isTimeout
          ? 'UPSTREAM_TIMEOUT'
          : isUnreachable
            ? 'UPSTREAM_UNREACHABLE'
            : 'UPSTREAM_ERROR';

        console.error(
          `[API-GATEWAY] Proxy Error: ${req?.method} ${req?.url} -> ${target}: ` +
            `${err?.code || ''} ${err?.message || err} [${errorCode}]`
        );

        if (res && typeof res.writeHead === 'function' && !res.headersSent) {
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            success: false,
            error: isUnreachable ? 'SERVICE_UNAVAILABLE' : errorCode,
            errorCode,
            code: errorCode,
            status,
            message: isTimeout
              ? 'The backend service took too long to respond. Please try again.'
              : isUnreachable
                ? 'Backend service is starting up or temporarily unavailable. Please try again in a few seconds.'
                : 'The backend service could not complete the request. Please try again.',
            // Only an unreachable upstream is safe to repeat: the request never
            // reached it, so nothing ran downstream. A timeout may have been
            // processed and must not be replayed blindly.
            retryable: isUnreachable,
          }));
        }
      },
    },
  });

  return (req: any, res: any, next: any) => proxy(req, res, next);
};

dotenv.config();

if (!process.env.INTERNAL_SERVICE_KEY) {
  throw new Error('INTERNAL_SERVICE_KEY must be set in environment variables');
}
if (!process.env.JWT_SECRET) {
  throw new Error('JWT_SECRET must be set in environment variables');
}

const app = express();

app.set('trust proxy', 'loopback');

import { corsMiddleware } from './utils/corsConfig';

// Apply environment-aware CORS middleware with strict allowlist
app.use(corsMiddleware);

// Gzip compression for payloads >= 1KB
app.use(compression({ threshold: 1024, level: 6 }));

// Security headers (keep CSP false for dev compatibility)
app.use(helmet({ contentSecurityPolicy: false }));

const isProd = process.env.NODE_ENV === 'production';

import { correlationMiddleware, logger, sendSuccess, sendError, ErrorCodes, readAccessToken, isAdminSessionRole, isMutatingHttpMethod } from '@bharatclap/shared';
import RedisStore from 'rate-limit-redis';
import { createClient } from 'redis';

// Configure Redis Client for Rate Limiting Store
const redisUrl = process.env.REDIS_URL || 'redis://127.0.0.1:6379';
const REDIS_COMMAND_TIMEOUT_MS = 1000;
const redisClient = createClient({
  url: redisUrl,
  // node-redis queues commands while it is disconnected and never rejects them, so
  // a dead Redis left every rate-limit check hanging and took all of /api down with
  // it (the gateway kept serving /health the whole time). Rejecting instead is what
  // the fail-open wrapper below needs to be able to fall back.
  disableOfflineQueue: true,
});
redisClient.on('error', (err) => console.error('[GATEWAY-REDIS] Redis Client Error:', err?.message || err));
redisClient.connect().catch(() => console.warn('[GATEWAY-REDIS] Redis connection failed, falling back to memory store'));

/**
 * Send a rate-limit command with a deadline. This version of node-redis has no
 * commandTimeout option, and a socket that is connected but not answering would
 * hang the request exactly like a dead one -- so a stalled Redis has to fail the
 * same way an absent one does. The abandoned command settling later is harmless:
 * the promise it resolves is already ignored.
 *
 * Always returns a promise, never throws synchronously. Redis is not reachable
 * yet when the module body builds the stores, and a synchronous rejection there
 * would be an unhandled crash on startup rather than a degraded request.
 */
const sendRateLimitCommand = (args: string[]): Promise<any> => {
  if (!redisClient.isReady) return Promise.reject(new Error('redis not ready'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`redis command timed out after ${REDIS_COMMAND_TIMEOUT_MS}ms`)),
      REDIS_COMMAND_TIMEOUT_MS
    );
    redisClient.sendCommand(args).then(resolve, reject).finally(() => clearTimeout(timer));
  });
};

/**
 * Wrap a store so a Redis problem degrades rate limiting instead of hanging the
 * API. When the counter cannot be read the request is allowed through with a zero
 * hit count: losing rate limiting for a few seconds is recoverable, an endpoint
 * that never responds is not. The gateway's node-redis client reconnects on its
 * own, so counting resumes as soon as Redis is back.
 */
const failOpen = (inner: any): any => ({
  localKeys: false,
  init: (options: any) => inner?.init?.(options),
  increment: async (key: string) => {
    if (!redisClient.isReady) {
      return { totalHits: 0, resetTime: undefined };
    }
    try {
      return await inner.increment(key);
    } catch (err: any) {
      console.error('[GATEWAY-REDIS] rate limit read failed, allowing request:', err?.message || err);
      return { totalHits: 0, resetTime: undefined };
    }
  },
  decrement: async (key: string) => {
    try { await inner.decrement(key); } catch { /* best effort */ }
  },
  // express-rate-limit 8 checks for resetKey by name at construction and throws on
  // an unknown shape, so this wrapper has to use the current spelling.
  resetKey: async (key: string) => {
    try { await (inner.resetKey ?? inner.reset)?.(key); } catch { /* best effort */ }
  },
  resetAll: async () => {
    try { await inner.resetAll?.(); } catch { /* best effort */ }
  },
  shutdown: async () => {
    try { await inner.shutdown?.(); } catch { /* best effort */ }
  },
});

const createRedisStore = () => {
  // Built once, but the liveness check inside failOpen runs per request rather than
  // at boot: the client keeps retrying in the background, so Redis coming back has
  // to restore shared counting without restarting the gateway. Boot-time-only
  // detection was the original defect -- a gateway that started while Redis was
  // down was stuck on the in-memory store forever, and one that started with Redis
  // up was stuck on a dead store.
  const inner = new RedisStore({
    sendCommand: (...args: string[]) => sendRateLimitCommand(args),
  });
  // The RedisStore constructor fires two SCRIPT LOAD commands, which cannot land
  // this early: connect() is still in flight, so Redis is not ready yet. Left alone
  // those rejections are unhandled and take the process down. Swallowing them is
  // safe -- rate-limit-redis re-loads a script on NOSCRIPT when a request needs it.
  Promise.resolve((inner as any).incrementScriptSha).catch(() => undefined);
  Promise.resolve((inner as any).getScriptSha).catch(() => undefined);
  return failOpen(inner);
};

// Rate Limiters
const globalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: isProd ? 300 : 10000,
  standardHeaders: true,
  legacyHeaders: false,
  store: createRedisStore(),
  validate: { singleCount: false },
  message: {
    success: false,
    error: 'TOO_MANY_REQUESTS',
    errorCode: ErrorCodes.RATE_LIMIT_EXCEEDED,
    message: 'Too many requests from this IP, please try again after 15 minutes.'
  }
});

const authOtpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: isProd ? 20 : 1000,
  standardHeaders: true,
  legacyHeaders: false,
  store: createRedisStore(),
  validate: { singleCount: false },
  message: {
    success: false,
    error: 'TOO_MANY_REQUESTS',
    errorCode: ErrorCodes.RATE_LIMIT_EXCEEDED,
    message: 'Request rate limit reached. Please try again after a few minutes.'
  }
});

// Rate limiter for location / serviceability checks
const serviceabilityLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: isProd ? 120 : 5000,
  standardHeaders: true,
  legacyHeaders: false,
  store: createRedisStore(),
  validate: { singleCount: false },
  message: {
    success: false,
    error: 'TOO_MANY_REQUESTS',
    errorCode: ErrorCodes.RATE_LIMIT_EXCEEDED,
    message: 'Too many serviceability requests. Please try again after a few minutes.'
  }
});

// Client-error reports are diagnostic, not a business action, but they are
// still a public write endpoint. The cap keeps a broken client (or a bot) from
// filling the log table.
const clientErrorLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: isProd ? 60 : 2000,
  standardHeaders: true,
  legacyHeaders: false,
  store: createRedisStore(),
  validate: { singleCount: false },
  message: {
    success: false,
    error: 'TOO_MANY_REQUESTS',
    errorCode: ErrorCodes.RATE_LIMIT_EXCEEDED,
    message: 'Too many error reports from this client. Please try again later.'
  }
});

// Apply tighter rate limits to sensitive routes first
app.use('/api/users/login', authOtpLimiter);
app.use('/api/users/send-otp', authOtpLimiter);
app.use('/api/users/verify-otp', authOtpLimiter);
app.use('/api/users/forgot-password', authOtpLimiter);
app.use('/api/users/verify-reset-otp', authOtpLimiter);
app.use('/api/users/reset-password', authOtpLimiter);
app.use('/api/bookings/otp/verify-start', authOtpLimiter);
app.use('/api/serviceability', serviceabilityLimiter);
app.use('/api/client-errors', clientErrorLimiter);

// Apply global rate limit to all API routes
app.use('/api', globalLimiter);


// Security Middleware: Strip x-internal-service-key and authoritative bypass parameters from external client requests
app.use(stripInternalHeaders);

// Global Correlation ID Middleware from @bharatclap/shared
app.use(correlationMiddleware);

// HTTP Request Logger & Response Time Tracking (Structured JSON Telemetry)
app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    const duration = Date.now() - start;
    logger.info('HTTP Request Processed', {
      service: 'api-gateway',
      action: 'PROXY_HTTP_REQUEST',
      metadata: {
        method: req.method,
        url: req.url,
        statusCode: res.statusCode,
        durationMs: duration
      }
    });
  });
  next();
});

const AUTH_SERVICE = process.env.AUTH_SERVICE_URL || 'http://127.0.0.1:5001';
const CATALOG_SERVICE = process.env.CATALOG_SERVICE_URL || 'http://127.0.0.1:5002';
const PROVIDER_SERVICE = process.env.PROVIDER_SERVICE_URL || 'http://127.0.0.1:5003';
const BOOKING_SERVICE = process.env.BOOKING_SERVICE_URL || 'http://127.0.0.1:5004';
const PAYMENT_SERVICE = process.env.PAYMENT_SERVICE_URL || 'http://127.0.0.1:5005';
const NOTIFICATION_SERVICE = process.env.NOTIFICATION_SERVICE_URL || 'http://127.0.0.1:5006';
const REFUND_SERVICE = process.env.REFUND_SERVICE_URL || 'http://127.0.0.1:5007';
const ADMIN_SERVICE = process.env.ADMIN_SERVICE_URL || 'http://127.0.0.1:5008';
// Masking is embedded in booking-service (Stage 2 consolidation).
// /api/masking routes through BOOKING_SERVICE.

// ----------------------------------------------------
// CUSTOMER BFF — aggregated endpoints (must be BEFORE proxy routes)
// Old direct-service APIs remain available for backward compatibility.
// ----------------------------------------------------
import bffRoutes from './routes/bffRoutes';
app.use('/api/customer', bffRoutes);

// Browser-reported client errors. The browser posts here; the gateway
// validates the payload and forwards it to a service that owns the log table.
import clientErrorRoutes from './routes/clientErrorRoutes';
app.use('/api/client-errors', clientErrorRoutes);

// Gateway-level defense-in-depth auth for administrative control plane.
// NOTE: this is a coarse, fast role pre-filter only (signature + expiry + role
// claim). It does NOT check live status / token_version revocation. The
// authoritative revocation check (active status, isDeleted, token_version bump,
// live role + permissions, fail-closed) is enforced in admin-service
// authMiddleware via the live /internal/:id lookup, which every non-public
// admin route passes through. Routes proxied directly to sibling services
// (e.g. /api/admin/coupons -> catalog, /api/admin/{dashboard,charts,reports}
// -> booking) are independently gated by those services' own protect+admin
// middleware. Do not rely on this layer alone to revoke sessions.

const gatewayAdminAuth = (req: Request, res: Response, next: NextFunction): void => {
  const reqUrl = req.originalUrl || req.url || '';
  const isAdminPath = reqUrl.startsWith('/api/v1/admin') || reqUrl.startsWith('/api/admin');
  const isPublicExempt = reqUrl === '/api/v1/admin/health' || reqUrl === '/api/v1/admin/ready' || reqUrl === '/api/v1/admin/metrics' || reqUrl.startsWith('/api/v1/public') || reqUrl.startsWith('/api/v1/platform');

  if (!isAdminPath || isPublicExempt) {
    return next();
  }

  const token = readAccessToken(req);
  if (!token) {
    res.status(401).json({
      success: false,
      message: 'Authentication required: missing or malformed token',
      errorCode: 'UNAUTHENTICATED'
    });
    return;
  }

  // CSRF protection: block cross-site cookie-authenticated mutating requests lacking XMLHttpRequest header
  const isCookieAuth = !req.headers.authorization;
  const isMutating = isMutatingHttpMethod(req.method);
  if (isCookieAuth && isMutating && req.get('X-Requested-With') !== 'XMLHttpRequest') {
    res.status(403).json({
      success: false,
      message: 'Missing required CSRF header (X-Requested-With: XMLHttpRequest)',
      errorCode: 'FORBIDDEN_CSRF'
    });
    return;
  }

  const secret = process.env.JWT_SECRET;
  if (!secret) {
    res.status(500).json({
      success: false,
      message: 'Server configuration error: JWT_SECRET missing',
      errorCode: 'CONFIG_ERROR'
    });
    return;
  }

  try {
    const decoded = jwt.verify(token, secret, { algorithms: ['HS256'] }) as any;
    const tokenRole = (decoded?.role || '').toLowerCase();
    const adminRole = (decoded?.admin_role || '').toLowerCase();

    if (!isAdminSessionRole(tokenRole) && !isAdminSessionRole(adminRole)) {
      res.status(403).json({
        success: false,
        message: 'Forbidden: Admin privileges required',
        errorCode: 'FORBIDDEN_NOT_ADMIN'
      });
      return;
    }
    // Ensure downstream proxied services receive Authorization Bearer header
    if (!req.headers.authorization) {
      req.headers.authorization = `Bearer ${token}`;
    }

    next();
  } catch (err: any) {
    res.status(401).json({
      success: false,
      message: err.name === 'TokenExpiredError' ? 'Token expired' : 'Invalid or expired token',
      errorCode: 'INVALID_TOKEN'
    });
  }
};

app.use(gatewayAdminAuth);

// Cookie authentication for every other proxied API path. The admin control
// plane above already translates the cookie into a bearer token (and applies
// the stricter CSRF rule); this middleware does the same for the rest of the
// API so the browser can authenticate with its httpOnly cookie alone.
import { gatewayCookieAuth } from './middleware/cookieAuth';
app.use(gatewayCookieAuth);

// Proxy /api/admin/coupons to CATALOG_SERVICE (must precede generic /api/admin proxy)
//
// The admin coupon LIST is proxied on its own, to the catalog service's
// admin-scoped route: the public `GET /api/coupons` deliberately drops the
// marketing budget and redemption counters, which the admin screen still
// displays. Only the LIST is split, so a POST to the same URL (create) keeps
// mapping onto `POST /api/coupons`.
app.use(createProxyMiddleware({
  pathFilter: (path: string, req: any) =>
    req?.method === 'GET' && (path === '/api/admin/coupons' || path === '/api/admin/coupons/'),
  target: CATALOG_SERVICE,
  changeOrigin: true,
  pathRewrite: {
    '^/api/admin/coupons/?$': '/api/coupons/admin'
  }
}));

app.use(createProxyMiddleware({
  pathFilter: (path: string) => path.startsWith('/api/admin/coupons'),
  target: CATALOG_SERVICE,
  changeOrigin: true,
  pathRewrite: {
    '^/api/admin/coupons': '/api/coupons'
  }
}));

// Proxy /api/v1/admin, /api/v1/public, and /api/v1/platform to dedicated Admin Aggregation Service (BFF)
app.use(createProxyMiddleware({
  pathFilter: (path: string) => (path.startsWith('/api/v1/admin') || path.startsWith('/api/admin') || path.startsWith('/api/v1/public') || path.startsWith('/api/v1/platform')) && !path.startsWith('/api/admin/coupons'),
  target: ADMIN_SERVICE,
  changeOrigin: true
}));


// ----------------------------------------------------
// 1. AUTH SERVICE & USER BOOKING ALIAS PROXIES
// ----------------------------------------------------
app.use(createProxyMiddleware({
  pathFilter: (path: string) => path === '/api/user/bookings' || path === '/api/users/bookings',
  target: BOOKING_SERVICE,
  changeOrigin: true,
  pathRewrite: {
    '^/api/user/bookings': '/api/bookings/my',
    '^/api/users/bookings': '/api/bookings/my'
  }
}));

app.use(createProxyMiddleware({
  pathFilter: '/api/users',
  target: AUTH_SERVICE,
  changeOrigin: true
}));

app.use(createProxyMiddleware({
  pathFilter: '/api/locations',
  target: AUTH_SERVICE,
  changeOrigin: true
}));

app.use(createProxyMiddleware({
  pathFilter: '/api/addresses',
  target: AUTH_SERVICE,
  changeOrigin: true,
  proxyTimeout: 30000, // 30s timeout to prevent indefinite proxy hang
  pathRewrite: {
    '^/api/addresses': '/api/address'
  }
}));

app.use(createProxyMiddleware({
  pathFilter: '/api/address',
  target: AUTH_SERVICE,
  changeOrigin: true
}));

app.use(createProxyMiddleware({
  pathFilter: '/api/contact',
  target: AUTH_SERVICE,
  changeOrigin: true
}));

// ----------------------------------------------------
// 2. CATALOG SERVICE PROXIES (Port 5002)
// ----------------------------------------------------
app.use(createProxyMiddleware({
  pathFilter: '/api/categories',
  target: CATALOG_SERVICE,
  changeOrigin: true
}));

app.use(createProxyMiddleware({
  pathFilter: '/api/services',
  target: CATALOG_SERVICE,
  changeOrigin: true
}));

app.use(createProxyMiddleware({
  pathFilter: '/api/sub-services',
  target: CATALOG_SERVICE,
  changeOrigin: true
}));

app.use(createProxyMiddleware({
  pathFilter: '/api/banners',
  target: CATALOG_SERVICE,
  changeOrigin: true
}));

app.use(createProxyMiddleware({
  pathFilter: '/api/offers',
  target: CATALOG_SERVICE,
  changeOrigin: true
}));


app.use(createProxyMiddleware({
  pathFilter: '/api/coupons',
  target: CATALOG_SERVICE,
  changeOrigin: true
}));

app.use(createProxyMiddleware({
  pathFilter: '/api/memberships',
  target: CATALOG_SERVICE,
  changeOrigin: true
}));

app.use(createProxyMiddleware({
  pathFilter: '/api/commissions',
  target: CATALOG_SERVICE,
  changeOrigin: true
}));

app.use(createProxyMiddleware({
  pathFilter: '/api/fee-rules',
  target: CATALOG_SERVICE,
  changeOrigin: true
}));

app.use(createProxyMiddleware({
  pathFilter: '/api/serviceability',
  target: CATALOG_SERVICE,
  changeOrigin: true
}));

app.use(createProxyMiddleware({
  pathFilter: '/api/cities',
  target: CATALOG_SERVICE,
  changeOrigin: true
}));

app.use(createProxyMiddleware({
  pathFilter: '/api/settings',
  target: CATALOG_SERVICE,
  changeOrigin: true,
  proxyTimeout: 10000
}));

app.use(createProxyMiddleware({
  pathFilter: '/api/timeslot-rules',
  target: CATALOG_SERVICE,
  changeOrigin: true,
  proxyTimeout: 10000
}));

app.use(createProxyMiddleware({
  pathFilter: '/api/accessories',
  target: CATALOG_SERVICE,
  changeOrigin: true
}));

app.use(createProxyMiddleware({
  pathFilter: '/uploads',
  target: CATALOG_SERVICE,
  changeOrigin: true
}));

// ----------------------------------------------------
// 3. PROVIDER SERVICE PROXIES (Port 5003)
// ----------------------------------------------------

app.use(createProxyMiddleware({
  pathFilter: '/api/providers',
  target: PROVIDER_SERVICE,
  changeOrigin: true,
  // Identity-docs PUT (/api/providers/me) uploads base64 photos and does
  // synchronous Cloudinary uploads; the old 30s cap aborted the upstream
  // socket (raw-body "request aborted") while provider-service was still
  // working. Match the mobile client's 120s timeout so the gateway is never
  // the first to give up.
  proxyTimeout: 120000,
  timeout: 120000
}));

app.use(createProxyMiddleware({
  pathFilter: '/api/payouts',
  target: PROVIDER_SERVICE,
  changeOrigin: true
}));

app.use(createProxyMiddleware({
  pathFilter: '/api/provider-services',
  target: PROVIDER_SERVICE,
  changeOrigin: true
}));

app.use(createProxyMiddleware({
  pathFilter: '/api/wallets',
  target: PROVIDER_SERVICE,
  changeOrigin: true
}));

app.use(createProxyMiddleware({
  pathFilter: '/api/starter-kits',
  target: PROVIDER_SERVICE,
  changeOrigin: true
}));

app.use(createProxyMiddleware({
  pathFilter: '/api/kit-orders',
  target: PROVIDER_SERVICE,
  changeOrigin: true
}));

app.use(createProxyMiddleware({
  pathFilter: '/api/accessory-orders',
  target: PROVIDER_SERVICE,
  changeOrigin: true
}));

app.use(createProxyMiddleware({
  pathFilter: '/api/waivers',
  target: PROVIDER_SERVICE,
  changeOrigin: true
}));

// ----------------------------------------------------
// 4. BOOKING SERVICE PROXIES (Port 5004)
// ----------------------------------------------------
app.use(createProxyMiddleware({
  pathFilter: '/api/chat',
  target: BOOKING_SERVICE,
  changeOrigin: true
}));

app.use(createProxyMiddleware({
  pathFilter: '/api/bookings',
  target: BOOKING_SERVICE,
  changeOrigin: true,
  proxyTimeout: 30000,
  timeout: 30000
}));

app.use(createProxyMiddleware({
  pathFilter: '/api/masking',
  target: BOOKING_SERVICE,
  changeOrigin: true,
  proxyTimeout: 30000,
  timeout: 30000
}));

// Telephony webhooks are served under /api/masking/webhooks/telephony/* so they
// stay behind the /api global rate limiter. Masking is embedded in
// booking-service (Stage 2 consolidation).

app.use(createProxyMiddleware({
  pathFilter: '/api/cart',
  target: BOOKING_SERVICE,
  changeOrigin: true
}));

app.use(createProxyMiddleware({
  pathFilter: '/api/reviews',
  target: BOOKING_SERVICE,
  changeOrigin: true
}));

app.use(createProxyMiddleware({
  pathFilter: '/api/complaints',
  target: BOOKING_SERVICE,
  changeOrigin: true
}));

app.use(createProxyMiddleware({
  pathFilter: '/api/admin/dashboard',
  target: BOOKING_SERVICE,
  changeOrigin: true
}));

app.use(createProxyMiddleware({
  pathFilter: '/api/admin/charts',
  target: BOOKING_SERVICE,
  changeOrigin: true
}));

app.use(createProxyMiddleware({
  pathFilter: '/api/admin/reports',
  target: BOOKING_SERVICE,
  changeOrigin: true
}));

app.use(createProxyMiddleware({
  pathFilter: '/api/admin/refund-policy',
  target: BOOKING_SERVICE,
  changeOrigin: true
}));

app.use(createProxyMiddleware({
  pathFilter: '/api/admin/provider-response-analytics',
  target: BOOKING_SERVICE,
  changeOrigin: true
}));

// ----------------------------------------------------
// 5. PAYMENT SERVICE PROXIES (Port 5005)
// ----------------------------------------------------
app.use(createProxyMiddleware({
  pathFilter: '/api/payments',
  target: PAYMENT_SERVICE,
  changeOrigin: true
}));

// ----------------------------------------------------
// 6. REFUND SERVICE PROXIES (Port 5007 - Standalone Engine)
// ----------------------------------------------------
app.use(createProxyMiddleware({
  pathFilter: '/api/refunds',
  target: REFUND_SERVICE,
  changeOrigin: true
}));

// ----------------------------------------------------
// 6. NOTIFICATION SERVICE PROXIES (Port 5006)
// ----------------------------------------------------
app.use(createProxyMiddleware({
  pathFilter: '/api/reports',
  target: NOTIFICATION_SERVICE,
  changeOrigin: true,
  pathRewrite: {
    '^/api/reports': '/api/notifications/reports'
  }
}));

app.use(createProxyMiddleware({
  pathFilter: '/api/notifications',
  target: NOTIFICATION_SERVICE,
  changeOrigin: true
}));

// Health & Readiness Endpoints
app.get(['/health', '/health/live', '/api/health'], (req: Request, res: Response) => {
  res.status(200).json({
    status: 'UP',
    service: 'api-gateway',
    uptimeSeconds: Math.floor(process.uptime()),
    timestamp: new Date().toISOString()
  });
});

app.get(['/ready', '/health/ready'], (req: Request, res: Response) => {
  // isReady, not isOpen: isOpen can read true while the socket is still being
  // re-established, which is how this endpoint reported redis UP during the outage.
  // Stays 200 -- the gateway serves traffic with the limiter failed open.
  const redisOk = redisClient.isReady;
  res.status(200).json({
    status: redisOk ? 'READY' : 'DEGRADED',
    service: 'api-gateway',
    dependencies: {
      redis: redisOk ? 'UP' : 'DEGRADED'
    },
    rateLimiting: redisOk ? 'redis' : 'fail-open',
    timestamp: new Date().toISOString()
  });
});

app.get('/metrics', (req: Request, res: Response) => {
  res.setHeader('Content-Type', 'text/plain');
  res.send(`# HELP gateway_uptime_seconds Process uptime in seconds\n# TYPE gateway_uptime_seconds gauge\ngateway_uptime_seconds ${process.uptime()}\n`);
});

export default app;


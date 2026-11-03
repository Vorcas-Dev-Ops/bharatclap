import express, { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import cors from 'cors';
import compression from 'compression';
import { createProxyMiddleware as rawCreateProxyMiddleware } from 'http-proxy-middleware';
import dotenv from 'dotenv';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';

const createProxyMiddleware = (options: any) => {
  const { pathFilter, target, ...restOptions } = options;
  const filterFn = typeof pathFilter === 'string'
    ? (path: string) => path.startsWith(pathFilter)
    : pathFilter;

  return (req: any, res: any, next: any) => {
    const proxy = rawCreateProxyMiddleware({
      pathFilter: filterFn,
      target,
      proxyTimeout: 15000,
      timeout: 15000,
      on: {
        error: (err: any, req: any, res: any) => {
          console.error(`[API-GATEWAY] Proxy Error: ${req.method} ${req.url} -> ${target}:`, err?.message || err);
          if (res && typeof res.writeHead === 'function' && !res.headersSent) {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              error: 'SERVICE_UNAVAILABLE',
              message: 'Backend service is starting up or temporarily unavailable. Please try again in a few seconds.',
              code: 503
            }));
          }
        }
      },
      ...restOptions
    });

    return proxy(req, res, next);
  };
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

import { correlationMiddleware, logger, sendSuccess, sendError, ErrorCodes, readAccessToken } from '@bharatclap/shared';
import RedisStore from 'rate-limit-redis';
import { createClient } from 'redis';

// Configure Redis Client for Rate Limiting Store
const redisUrl = process.env.REDIS_URL || 'redis://127.0.0.1:6379';
const redisClient = createClient({ url: redisUrl });
redisClient.on('error', (err) => console.error('[GATEWAY-REDIS] Redis Client Error:', err?.message || err));
redisClient.connect().catch(() => console.warn('[GATEWAY-REDIS] Redis connection failed, falling back to memory store'));

const createRedisStore = () => {
  if (redisClient.isOpen) {
    return new RedisStore({
      // @ts-ignore
      sendCommand: (...args: string[]) => redisClient.sendCommand(args)
    });
  }
  return undefined; // fallback to express-rate-limit in-memory store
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

// Apply tighter rate limits to sensitive routes first
app.use('/api/users/login', authOtpLimiter);
app.use('/api/users/send-otp', authOtpLimiter);
app.use('/api/users/verify-otp', authOtpLimiter);
app.use('/api/users/forgot-password', authOtpLimiter);
app.use('/api/users/verify-reset-otp', authOtpLimiter);
app.use('/api/users/reset-password', authOtpLimiter);
app.use('/api/bookings/otp/verify-start', authOtpLimiter);
app.use('/api/serviceability', serviceabilityLimiter);

// Apply global rate limit to all API routes
app.use('/api', globalLimiter);


// Security Middleware: Strip x-internal-service-key and authoritative bypass parameters from external client requests
app.use((req, res, next) => {
  if (req.headers['x-internal-service-key']) {
    delete req.headers['x-internal-service-key'];
  }
  if (req.headers['x-authoritative']) {
    delete req.headers['x-authoritative'];
  }
  if (req.query && (req.query as any).authoritative) {
    delete (req.query as any).authoritative;
  }
  next();
});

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

// ----------------------------------------------------
// CUSTOMER BFF — aggregated endpoints (must be BEFORE proxy routes)
// Old direct-service APIs remain available for backward compatibility.
// ----------------------------------------------------
import bffRoutes from './routes/bffRoutes';
app.use('/api/customer', bffRoutes);

// Gateway-level defense-in-depth auth for administrative control plane
const ADMIN_ROLES = ['admin', 'super_admin', 'operations_admin', 'finance_admin', 'support_admin'];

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
  const isMutating = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method.toUpperCase());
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

    if (!ADMIN_ROLES.includes(tokenRole) && !ADMIN_ROLES.includes(adminRole)) {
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

// Proxy /api/admin/coupons to CATALOG_SERVICE (must precede generic /api/admin proxy)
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
  proxyTimeout: 30000,
  timeout: 30000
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
  const redisOk = redisClient.isOpen;
  res.status(200).json({
    status: redisOk ? 'READY' : 'DEGRADED',
    service: 'api-gateway',
    dependencies: {
      redis: redisOk ? 'UP' : 'DEGRADED'
    },
    timestamp: new Date().toISOString()
  });
});

app.get('/metrics', (req: Request, res: Response) => {
  res.setHeader('Content-Type', 'text/plain');
  res.send(`# HELP gateway_uptime_seconds Process uptime in seconds\n# TYPE gateway_uptime_seconds gauge\ngateway_uptime_seconds ${process.uptime()}\n`);
});

export default app;


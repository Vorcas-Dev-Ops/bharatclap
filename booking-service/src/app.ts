import dotenv from "dotenv";
dotenv.config();

import express from "express";
import cors from "cors";
import helmet from "helmet";
import bookingRoutes from "./routes/bookingRoutes";
import cartRoutes from "./routes/cartRoutes";
import reviewRoutes from "./routes/reviewRoutes";
import complaintRoutes from "./routes/complaintRoutes";
import dashboardRoutes from "./routes/dashboardRoutes";
import chartRoutes from "./routes/chartRoutes";
import reportRoutes from "./routes/reportRoutes";
import refundPolicyRoutes from "./routes/refundPolicyRoutes";
import reschedulePolicyRoutes from "./routes/reschedulePolicyRoutes";
import gracePolicyRoutes from "./routes/gracePolicyRoutes";
import providerResponseAnalyticsRoutes from "./routes/providerResponseAnalyticsRoutes";
import financeAnalyticsRoutes from "./routes/financeAnalyticsRoutes";

const app = express();

app.set('trust proxy', 'loopback');

app.use(helmet());

const isDev = process.env.NODE_ENV !== 'production';
const allowedOrigins = process.env.CORS_ORIGINS
  ? process.env.CORS_ORIGINS.split(',').map(o => o.trim()).filter(Boolean)
  : ['http://localhost:3000', 'http://localhost:5173', 'https://bharatclap.in', 'http://localhost:5000'];

app.use(cors({
  origin: (origin, callback) => {
    if (!origin || allowedOrigins.includes(origin) || (isDev && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin))) {
      callback(null, true);
    } else {
      callback(null, false);
    }
  },
  credentials: true
}));

app.use((req, res, next) => {
  const originalJson = res.json;
  res.json = function (body) {
    if (res.statusCode === 500) {
      console.error('[500 ERROR INTERCEPTOR]', body);
      return originalJson.call(this, { message: body?.message || body?.error || 'Internal Server Error' });
    }
    return originalJson.call(this, body);
  };
  next();
});

// Body-size limits. Only the two job-execution endpoints carry base64 photos,
// so only they need the large limit. Every OTHER endpoint (including public
// ones such as /api/pricing/quote) is capped at 2 MB: the gateway proxies the
// raw request body without parsing it, so this service is the only place a
// body size can be bounded — a 50 MB allowance on a public route is a cheap
// memory-exhaustion vector.
const PHOTO_BODY_LIMIT = '50mb';
const DEFAULT_BODY_LIMIT = '2mb';

app.use('/api/bookings/:id/start-service', express.json({ limit: PHOTO_BODY_LIMIT }));
app.use('/api/bookings/:id/start-service', express.urlencoded({ limit: PHOTO_BODY_LIMIT, extended: true }));
app.use('/api/bookings/:id/finish-service', express.json({ limit: PHOTO_BODY_LIMIT }));
app.use('/api/bookings/:id/finish-service', express.urlencoded({ limit: PHOTO_BODY_LIMIT, extended: true }));
app.use(express.json({ limit: DEFAULT_BODY_LIMIT }));
app.use(express.urlencoded({ limit: DEFAULT_BODY_LIMIT, extended: true }));

app.use((req, res, next) => {
  if (req.query && req.query.limit) {
    const parsedLimit = parseInt(req.query.limit as string, 10);
    if (!isNaN(parsedLimit)) {
      req.query.limit = String(Math.min(parsedLimit, 100));
    }
  }
  next();
});

import { correlationMiddleware, globalErrorHandler, sendSuccess, sendError, ErrorCodes, logRoutes } from "@bharatclap/shared";
import chatRoutes from "./routes/chatRoutes";
import pricingRoutes from "./routes/pricingRoutes";
import maskingRoutes from "./modules/masking/masking.routes";

app.use(correlationMiddleware);

app.use("/api/chat", chatRoutes);
// Finance & Revenue analytics must be mounted before the general /api/bookings
// router so its /:id catch-all can never swallow /admin/finance/* reads.
app.use("/api/bookings/admin/finance", financeAnalyticsRoutes);
app.use("/api/bookings", bookingRoutes);
// Single mount under /api so every path (incl. telephony webhooks) stays
// behind the gateway's /api rate limiter — no root mount, no route aliases
app.use("/api/masking", maskingRoutes);
app.use("/api/cart", cartRoutes);
app.use("/api/pricing", pricingRoutes);
app.use("/api/v1/pricing", pricingRoutes);
app.use("/api/reviews", reviewRoutes);
app.use("/api/complaints", complaintRoutes);
app.use("/api/admin/chat", chatRoutes);
app.use("/api/admin/dashboard", dashboardRoutes);
app.use("/api/admin/charts", chartRoutes);
app.use("/api/admin/reports", reportRoutes);
app.use("/api/admin/refund-policy", refundPolicyRoutes);
app.use("/api/admin/reschedule-policy", reschedulePolicyRoutes);
app.use("/api/admin/grace-policy", gracePolicyRoutes);
app.use("/api/admin/provider-response-analytics", providerResponseAnalyticsRoutes);

import { createLivenessHandler, createReadinessHandler } from '@bharatclap/shared';

// Health, Readiness & Metrics Endpoints
app.get(['/health', '/health/live'], createLivenessHandler('booking-service'));
app.get(['/ready', '/health/ready'], createReadinessHandler({ serviceName: 'booking-service', isRedisCritical: false }));

app.get('/metrics', (_req, res) => {
  res.setHeader('Content-Type', 'text/plain');
  res.send(`# HELP booking_uptime_seconds Uptime in seconds\n# TYPE booking_uptime_seconds gauge\nbooking_uptime_seconds ${process.uptime()}\n`);
});

app.use('/internal/logs', logRoutes);

// An oversized body is a client error, not an internal one. The shared error
// handler logs every unhandled error AND writes a row to logs.system_logs, so
// without this guard a single oversized POST (which an attacker can trigger
// at will on any public route) turns into a database write per request —
// log amplification against the one table used for incident forensics.
// Answer 413 directly, before the shared handler can reach the logger.
app.use((err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  const status = err?.status || err?.statusCode;
  if (err?.type === 'entity.too.large' || status === 413) {
    res.status(413).json({ message: 'Request body too large' });
    return;
  }
  next(err);
});

app.use(globalErrorHandler);

export default app;


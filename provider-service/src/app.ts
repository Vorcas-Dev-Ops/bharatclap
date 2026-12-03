import express from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import providerRoutes from "./routes/providerRoutes";
import providerServiceRoutes from "./routes/providerServiceRoutes";
import walletRoutes from "./routes/walletRoutes";
import payoutRoutes from "./routes/payoutRoutes";
import starterKitRoutes from "./routes/starterKitRoutes";
import kitOrderRoutes from "./routes/kitOrderRoutes";
import waiverRoutes from "./routes/waiverRoutes";
import accessoryOrderRoutes from "./routes/accessoryOrderRoutes";
import internalRoutes from "./routes/internalRoutes";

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
      // Never leak internal error details to clients in production.
      // Outside production, surface the real message so failures are diagnosable
      // instead of every 500 collapsing to a useless "Internal Server Error".
      if (process.env.NODE_ENV === 'production') {
        return originalJson.call(this, { message: 'Internal Server Error' });
      }
      return originalJson.call(this, { message: (body as any)?.message || 'Internal Server Error' });
    }
    return originalJson.call(this, body);
  };
  next();
});

app.use(express.json({
  limit: "50mb",
  // Razorpay webhook signatures are HMACs over the RAW request body.
  // Re-serializing req.body (key order/whitespace drift) breaks verification,
  // so stash the untouched buffer for the webhook controllers.
  verify: (req: any, _res, buf: Buffer) => {
    if (buf && buf.length) req.rawBody = buf.toString("utf8");
  },
}));
app.use(express.urlencoded({ limit: "50mb", extended: true }));
app.use(cookieParser());

app.use((req, res, next) => {
  if (req.query && req.query.limit) {
    const parsedLimit = parseInt(req.query.limit as string, 10);
    if (!isNaN(parsedLimit)) {
      req.query.limit = String(Math.min(parsedLimit, 100));
    }
  }
  next();
});

import { correlationMiddleware, globalErrorHandler, sendSuccess, sendError, ErrorCodes, logRoutes, requireCsrfForCookieAuth } from "@bharatclap/shared";

app.use(correlationMiddleware);
app.use(requireCsrfForCookieAuth);

app.use("/api/providers", providerRoutes);
app.use("/api/provider-services", providerServiceRoutes);
app.use("/api/wallets", walletRoutes);
app.use("/api/payouts", payoutRoutes);
app.use("/api/starter-kits", starterKitRoutes);
app.use("/api/kit-orders", kitOrderRoutes);
app.use("/api/accessory-orders", accessoryOrderRoutes);
app.use("/api/waivers", waiverRoutes);
app.use("/api/internal", internalRoutes);

import { createLivenessHandler, createReadinessHandler } from '@bharatclap/shared';
import { redisClient } from './services/socketService';

// Health, Readiness & Metrics Endpoints
app.get(['/health', '/health/live'], createLivenessHandler('provider-service'));
app.get(['/ready', '/health/ready'], createReadinessHandler({ serviceName: 'provider-service', redisClient, isRedisCritical: true }));

app.get('/metrics', (_req, res) => {
  res.setHeader('Content-Type', 'text/plain');
  res.send(`# HELP provider_uptime_seconds Uptime in seconds\n# TYPE provider_uptime_seconds gauge\nprovider_uptime_seconds ${process.uptime()}\n`);
});

app.use('/internal/logs', logRoutes);

app.use(globalErrorHandler);

export default app;

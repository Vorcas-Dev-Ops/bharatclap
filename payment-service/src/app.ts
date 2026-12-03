import express from 'express';
// Payment service entry app (restarted)
import cors from "cors";
import helmet from "helmet";
import paymentRoutes from "./routes/paymentRoutes";
import refundRoutes from "./routes/refundRoutes";
import userMembershipRoutes from "./routes/userMembershipRoutes";
import couponUsageRoutes from "./routes/couponUsageRoutes";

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

app.use(express.json({
  verify: (req: any, _res, buf) => {
    req.rawBody = buf;
  }
}));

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

app.use(correlationMiddleware);

app.use("/api/user-memberships", userMembershipRoutes);
app.use("/api/coupon-usages",    couponUsageRoutes);

app.use(
 "/api/payments",
 paymentRoutes
);
app.use(
 "/api/refunds",
 refundRoutes
);

import { createLivenessHandler, createReadinessHandler } from '@bharatclap/shared';

// Health, Readiness & Metrics Endpoints
app.get(['/health', '/health/live'], createLivenessHandler('payment-service'));
app.get(['/ready', '/health/ready'], createReadinessHandler({ serviceName: 'payment-service', isRedisCritical: false }));

app.get('/metrics', (_req, res) => {
  res.setHeader('Content-Type', 'text/plain');
  res.send(`# HELP payment_uptime_seconds Uptime in seconds\n# TYPE payment_uptime_seconds gauge\npayment_uptime_seconds ${process.uptime()}\n`);
});

app.use('/internal/logs', logRoutes);

app.use(globalErrorHandler);

export default app;

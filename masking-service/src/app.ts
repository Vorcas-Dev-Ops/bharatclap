import express from "express";
import cors from "cors";
import helmet from "helmet";
import maskingRoutes from "./routes/masking.routes";
import internalRoutes from "./routes/internal.routes";
import { correlationMiddleware, globalErrorHandler, logRoutes } from "@bharatclap/shared";
import { createLivenessHandler, createReadinessHandler } from '@bharatclap/shared';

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

app.use(express.json());
app.use(express.urlencoded({ extended: true })); // Exotel webhooks post form-encoded bodies

// Cap list endpoints defensively (same posture as notification-service)
app.use((req, res, next) => {
  if (req.query && req.query.limit) {
    const parsedLimit = parseInt(req.query.limit as string, 10);
    if (!isNaN(parsedLimit)) {
      req.query.limit = String(Math.min(parsedLimit, 100));
    }
  }
  next();
});

app.use(correlationMiddleware);

app.use("/api/masking", maskingRoutes);
// Internal lifecycle surface — never proxied by the gateway (x-internal-service-key only)
app.use("/internal/masking", internalRoutes);

// Health, Readiness & Metrics Endpoints
app.get(['/health', '/health/live'], createLivenessHandler('masking-service'));
app.get(['/ready', '/health/ready'], createReadinessHandler({ serviceName: 'masking-service', isRedisCritical: false }));

app.get('/metrics', (_req, res) => {
  res.setHeader('Content-Type', 'text/plain');
  res.send(`# HELP masking_uptime_seconds Uptime in seconds\n# TYPE masking_uptime_seconds gauge\nmasking_uptime_seconds ${process.uptime()}\n`);
});

app.use('/internal/logs', logRoutes);

app.use(globalErrorHandler);

export default app;

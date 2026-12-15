import express, { Request, Response } from 'express';
import helmet from 'helmet';
import { requestContextMiddleware } from './middlewares/requestContextMiddleware';
import { authMiddleware } from './middlewares/authMiddleware';
import { auditLoggerMiddleware } from './middlewares/auditLoggerMiddleware';
import { errorHandler } from './middlewares/errorHandler';
import { corsMiddleware } from './utils/corsConfig';
import { RateLimiters } from './middlewares/rateLimiterMiddleware';
import { idempotencyGuard } from './utils/idempotency';
import { isMutatingHttpMethod } from '@bharatclap/shared';
import { SystemService } from './services/system.service';

import customerRoutes from './routes/customer.routes';
import providerRoutes from './routes/provider.routes';
import dashboardRoutes from './routes/dashboard.routes';
import nocRoutes from './routes/noc.routes';
import financeRoutes from './routes/finance.routes';
import chatRoutes from './routes/chat.routes';
import reportsRoutes from './routes/reports.routes';
import searchRoutes from './routes/search.routes';
import settingsRoutes from './routes/settings.routes';
import featureFlagsRoutes from './routes/featureFlags.routes';
import auditRoutes from './routes/audit.routes';
import systemRoutes from './routes/system.routes';
import publicRoutes from './routes/public.routes';
import chartsRoutes from './routes/charts.routes';
import logsRoutes from './routes/logs.routes';

const app = express();

app.set('trust proxy', 'loopback');

app.use(helmet({ contentSecurityPolicy: false }));
// Explicit origin allowlist (same pattern as api-gateway) — never reflect any origin
app.use(corsMiddleware);
// Admin JSON payloads are small metadata; 50mb invites memory-exhaustion abuse
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

import { createLivenessHandler, createReadinessHandler } from '@bharatclap/shared';

// Global Context
app.use(requestContextMiddleware);

// Observability: Health, Readiness & Metrics Probes (Unauthenticated)
app.get(['/health', '/health/live', '/api/v1/admin/health'], createLivenessHandler('admin-service'));
app.get(['/ready', '/health/ready', '/api/v1/admin/ready'], createReadinessHandler({ serviceName: 'admin-service', isRedisCritical: false }));

// Public Endpoints (Unauthenticated, e.g. platform settings)
app.use('/api/v1/public', publicRoutes);
// Platform meta is public too — mounting it behind authMiddleware made it 401-only
app.use('/api/v1/platform', publicRoutes);

// Auth & Audit Middlewares for protected endpoints
app.use(authMiddleware);
app.use(auditLoggerMiddleware);

// Rate limiting: heavier budget for reads, tighter for write-heavy surfaces
app.use((req: Request, res: Response, next) => {
  const path = req.path;
  if (path.startsWith('/api/v1/admin/reports') || path.startsWith('/api/admin/reports')) return RateLimiters.reports(req, res, next);
  if (path.startsWith('/api/v1/admin/search') || path.startsWith('/api/admin/search')) return RateLimiters.search(req, res, next);
  if (path.startsWith('/api/v1/admin/settings') || path.startsWith('/api/admin/settings')) return RateLimiters.settings(req, res, next);
  if (isMutatingHttpMethod(req.method)) return RateLimiters.mutations(req, res, next);
  return RateLimiters.general(req, res, next);
});
// Replay protection for admin mutations carrying x-idempotency-key
app.use(idempotencyGuard());

app.get(['/metrics', '/api/v1/admin/metrics'], (req: Request, res: Response) => {
  res.setHeader('Content-Type', 'text/plain');
  res.send(`# HELP admin_service_uptime_seconds Process uptime\n# TYPE admin_service_uptime_seconds gauge\nadmin_service_uptime_seconds ${process.uptime()}\n`);
});

// Register Versioned Admin Control Plane Routes (/api/v1/admin/...)
app.use('/api/v1/admin/customers', customerRoutes);
app.use('/api/v1/admin/providers', providerRoutes);
app.use('/api/v1/admin/dashboard', dashboardRoutes);
app.use('/api/v1/admin/charts', chartsRoutes);
app.use('/api/v1/admin/noc', nocRoutes);
app.use('/api/v1/admin/finance', financeRoutes);
app.use('/api/v1/admin/chat', chatRoutes);
app.use('/api/v1/admin/reports', reportsRoutes);
app.use('/api/v1/admin/search', searchRoutes);
app.use('/api/v1/admin/settings', settingsRoutes);
app.use('/api/v1/admin/feature-flags', featureFlagsRoutes);
app.use('/api/v1/admin/audit', auditRoutes);
app.use('/api/v1/admin/system', systemRoutes);
app.use('/api/v1/admin/logs', logsRoutes);

// Backward Compatibility Routes (/api/admin/...)
app.use('/api/admin/customers', customerRoutes);
app.use('/api/admin/providers', providerRoutes);
app.use('/api/admin/dashboard', dashboardRoutes);
app.use('/api/admin/charts', chartsRoutes);
app.use('/api/admin/noc', nocRoutes);
app.use('/api/admin/finance', financeRoutes);
app.use('/api/admin/chat', chatRoutes);
app.use('/api/admin/reports', reportsRoutes);
app.use('/api/admin/search', searchRoutes);
app.use('/api/admin/settings', settingsRoutes);
app.use('/api/admin/feature-flags', featureFlagsRoutes);
app.use('/api/admin/audit', auditRoutes);
app.use('/api/admin/system', systemRoutes);
app.use('/api/admin/logs', logsRoutes);

// Global Error Handler
app.use(errorHandler);

export default app;

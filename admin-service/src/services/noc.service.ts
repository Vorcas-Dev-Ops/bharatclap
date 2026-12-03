import axios from 'axios';
import { CacheService } from '../cache/cache.service';
import { CacheKeys } from '../cache/cacheKeys';
import { CacheTTL } from '../cache/cacheTTL';
import { ENV } from '../config/env';
import { DashboardService } from './dashboard.service';

interface ServiceProbe {
  name: string;
  url: string;
  path?: string;
}

// Probed via each service's unauthenticated /health/live liveness route.
// Only services with a confirmed health endpoint are listed.
const SERVICES: ServiceProbe[] = [
  { name: 'Auth Service', url: ENV.AUTH_SERVICE_URL },
  { name: 'Catalog Service', url: ENV.CATALOG_SERVICE_URL },
  { name: 'Provider Service', url: ENV.PROVIDER_SERVICE_URL },
  { name: 'Booking Service', url: ENV.BOOKING_SERVICE_URL },
  { name: 'Payment Service', url: ENV.PAYMENT_SERVICE_URL },
  { name: 'Notification Service', url: ENV.NOTIFICATION_SERVICE_URL },
  { name: 'Refund Service', url: ENV.REFUND_SERVICE_URL },
  { name: 'Admin Service', url: `http://127.0.0.1:${ENV.PORT}`, path: '/api/v1/admin/health' },
];

async function probeService(entry: ServiceProbe) {
  const started = Date.now();
  try {
    await axios.get(`${entry.url}${entry.path || '/health/live'}`, { timeout: 2000 });
    return { name: entry.name, status: 'healthy', responseTime: Date.now() - started };
  } catch (err: any) {
    const status = err?.code === 'ECONNREFUSED' || !err?.response ? 'down' : 'degraded';
    return { name: entry.name, status, responseTime: err?.response ? Date.now() - started : null };
  }
}

/**
 * NOC telemetry from live health probes + booking-service KPIs. No
 * fabricated uptime/CPU/version figures: anything without a real source
 * is omitted, and the deployment block reads from actual env/build vars.
 */
export class NocService {
  static async getNocTelemetry() {
    const cacheKey = CacheKeys.nocTelemetry();
    const cached = await CacheService.get(cacheKey);
    if (cached) return cached;

    const [probes, dashboard] = await Promise.all([
      Promise.all(SERVICES.map(probeService)),
      DashboardService.getDashboardMetrics().catch(() => null),
    ]);

    const dto = {
      timestamp: new Date().toISOString(),
      services: probes,
      kpis: dashboard
        ? {
            totalUsers: dashboard.totalUsers ?? null,
            totalProviders: dashboard.totalProviders ?? null,
            bookingsToday: dashboard.bookingsToday ?? null,
            activeJobs: dashboard.activeJobs ?? null,
            completedToday: dashboard.completedToday ?? null,
            revenue: dashboard.totalRevenue ?? dashboard.revenue ?? null,
          }
        : null,
      kpisAvailable: !!dashboard,
      deployment: {
        version: process.env.APP_VERSION || 'unknown',
        commit: process.env.GIT_COMMIT || 'unknown',
        environment: process.env.NODE_ENV || 'development',
      },
    };

    await CacheService.set(cacheKey, dto, CacheTTL.NOC_TELEMETRY);
    return dto;
  }
}

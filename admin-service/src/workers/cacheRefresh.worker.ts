import { DashboardService } from '../services/dashboard.service';
import { NocService } from '../services/noc.service';
import { Logger } from '../logger/logger';

let refreshInterval: NodeJS.Timeout | null = null;

export class CacheRefreshWorker {
  static startWorker() {
    if (refreshInterval) return;
    Logger.info('Starting background cache refresh worker interval');

    refreshInterval = setInterval(async () => {
      try {
        // Only prefetch caches that do not depend on a per-request admin bearer
        await Promise.allSettled([
          DashboardService.getDashboardMetrics({}),
          NocService.getNocTelemetry(),
        ]);
      } catch (err: any) {
        Logger.warn('Cache refresh worker cycle warning', { error: err?.message });
      }
    }, 30000); // Every 30 seconds

    // Do not hold the event loop open on shutdown
    refreshInterval.unref();
  }

  static stopWorker() {
    if (refreshInterval) {
      clearInterval(refreshInterval);
      refreshInterval = null;
      Logger.info('Background cache refresh worker stopped');
    }
  }
}

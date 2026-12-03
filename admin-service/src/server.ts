// ponytail: admin aggregation BFF entry point
import app from './app';
import { AppConfig } from './config/app.config';
import { CacheService } from './cache/cache.service';
import { CacheRefreshWorker } from './workers/cacheRefresh.worker';
import { Logger } from './logger/logger';
import { closeRedis } from './config/redis';
import { matrixDrift, validateEnv } from '@bharatclap/shared';
import { RolePermissionsMap } from './config/permissions.config';

// Fail closed on misconfiguration: the control plane cannot verify admin
// tokens or call upstreams without these.
const REQUIRED_VARS = ['JWT_SECRET', 'INTERNAL_SERVICE_KEY'];
const missing = REQUIRED_VARS.filter((v) => !process.env[v]);
if (missing.length > 0) {
  Logger.error('ENV_VALIDATION_FAILURE', { missing, service: 'admin-service' });
  throw new Error(`[ENV VALIDATION ERROR] Missing required environment variables for admin-service: ${missing.join(', ')}`);
}

// Fail fast on an invalid environment: an unknown NODE_ENV, a container that
// does not state one, or a missing production secret must abort the boot
// instead of silently running with development behaviour.
validateEnv({ serviceName: 'admin-service' });

// F10: the BFF's role map and the canonical permission matrix must agree on the
// role set. A role known to one side only is an authorization hole, so fail
// fast at boot instead of discovering it per-request.
const roleDrift = matrixDrift(RolePermissionsMap);
if (roleDrift.length > 0) {
  Logger.error('PERMISSION_MATRIX_DRIFT', { roles: roleDrift, service: 'admin-service' });
  throw new Error(`[PERMISSION MATRIX DRIFT] RolePermissionsMap disagrees with the canonical matrix on: ${roleDrift.join(', ')}`);
}

const startServer = async () => {
  await CacheService.init();
  CacheRefreshWorker.startWorker();

  const server = app.listen(AppConfig.PORT, () => {
    console.log(`[ADMIN-SERVICE] Enterprise Aggregation BFF listening on port ${AppConfig.PORT} in ${AppConfig.NODE_ENV} mode`);
  });

  let shuttingDown = false;
  const gracefulShutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    Logger.info('SHUTDOWN_INITIATED', { signal, service: 'admin-service' });
    CacheRefreshWorker.stopWorker();

    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      // Do not wait forever on lingering keep-alive sockets
      setTimeout(resolve, 10000);
    });

    try {
      await closeRedis();
    } catch (err: any) {
      Logger.warn('SHUTDOWN_REDIS_CLOSE_FAILED', { error: err?.message });
    }
    Logger.info('SHUTDOWN_COMPLETE', { signal });
    process.exit(0);
  };

  process.once('SIGINT', () => void gracefulShutdown('SIGINT'));
  process.once('SIGTERM', () => void gracefulShutdown('SIGTERM'));
  process.on('unhandledRejection', (reason: any) => {
    Logger.error('UNHANDLED_REJECTION', { message: reason?.message || String(reason) });
  });
};

startServer().catch((err) => {
  Logger.error('ADMIN_SERVICE_STARTUP_FAILED', { error: err?.message });
  process.exit(1);
});

// ponytail: single source of truth for the service lifecycle helper —
// graceful shutdown, signal handling, readiness state and bounded EADDRINUSE
// retries. It used to be copied into every service (api-gateway, auth,
// booking, catalog, notification, payment, provider), which meant the copies
// drifted: some services handled SIGUSR2 and some did not, some exited after
// a signal and some did not, some closed the server only when it was
// listening and some did not.
//
// The mechanics live here; each service keeps only its own shutdown policy
// in src/utils/lifecycle.ts and delegates the implementation to this module.
import { Server } from 'http';

/** Signals that can trigger a graceful shutdown. */
export type LifecycleSignal = 'SIGINT' | 'SIGTERM' | 'SIGUSR2';

/**
 * What to do when the process sees an uncaught exception / unhandled
 * rejection.
 *
 * - `none`   do not register a listener at all, so Node keeps its default
 *             behaviour (print and exit non-zero).
 * - `log`    log the failure and keep running.
 * - `shutdown` log the failure, drain the service and exit non-zero.
 */
export type CrashPolicy = 'none' | 'log' | 'shutdown';

export interface LifecycleOptions {
  serviceName: string;
  port: number;
  server: Server;
  pgPool?: any;
  socketIO?: any;
  queues?: any[];
  intervals?: (NodeJS.Timeout | null)[];
  /** Arbitrary stop hooks (workers that own timeouts beyond their interval handle). */
  extraStops?: (Array<(() => void) | undefined | null>);
  maxRetries?: number;

  /** Skip re-installing the handlers when setup runs twice on the same server. */
  setupOnce?: boolean;
  /** Only close the server when it is actually listening. */
  closeOnlyIfListening?: boolean;
  /** Check `server.listening` before re-binding the port after EADDRINUSE. */
  rebindChecksListening?: boolean;

  /** Signals that trigger a graceful shutdown. */
  signals?: LifecycleSignal[];
  /** Register the SIGINT/SIGTERM listeners with `once` instead of `on`. */
  signalListenerOnce?: boolean;
  /** Exit the process once the graceful shutdown has finished. */
  exitOnSignal?: boolean;
  /** Re-raise SIGUSR2 after the shutdown so the default handler still runs. */
  reraiseSigusr2?: boolean;

  /** Uncaught exception policy. */
  onUncaughtException?: CrashPolicy;
  /** Unhandled rejection policy. */
  onUnhandledRejection?: CrashPolicy;

  /** Marker printed in front of the crash log lines. */
  crashMarker?: string;
  /** Log line used when the PostgreSQL pool is closed. */
  poolClosedMessage?: string;
  /** Log line used when the PostgreSQL pool fails to close. */
  poolCloseErrorMessage?: string;
}

let isReady = true;
export const isServiceReady = () => isReady;

export function setupLifecycle(options: LifecycleOptions): void {
  const {
    serviceName,
    port,
    server,
    pgPool,
    socketIO,
    queues = [],
    intervals = [],
    extraStops = [],
    maxRetries = 5,
    setupOnce = false,
    closeOnlyIfListening = false,
    rebindChecksListening = false,
    signals = ['SIGINT', 'SIGTERM', 'SIGUSR2'],
    signalListenerOnce = false,
    exitOnSignal = true,
    reraiseSigusr2 = true,
    onUncaughtException = 'shutdown',
    onUnhandledRejection = 'shutdown',
    crashMarker = '❌',
    poolClosedMessage = 'PostgreSQL pool closed',
    poolCloseErrorMessage = 'Error closing PG pool:',
  } = options;

  if (setupOnce) {
    if ((server as any)._lifecycleSetupDone) {
      return;
    }
    (server as any)._lifecycleSetupDone = true;
  }

  let isShuttingDown = false;
  let retryCount = 0;

  server.on('error', (err: any) => {
    if (err.code === 'EADDRINUSE' && !isShuttingDown) {
      retryCount++;
      if (retryCount <= maxRetries) {
        console.warn(`[${serviceName}] Port ${port} already in use, retrying in 1s (attempt ${retryCount}/${maxRetries})...`);
        setTimeout(() => {
          if (isShuttingDown) return;
          if (rebindChecksListening) {
            if (server.listening) {
              server.close(() => {
                try { server.listen(port, '0.0.0.0'); } catch {}
              });
            } else {
              try { server.listen(port, '0.0.0.0'); } catch {}
            }
            return;
          }
          try {
            server.close(() => {
              server.listen(port, '0.0.0.0');
            });
          } catch {
            server.listen(port, '0.0.0.0');
          }
        }, 1000);
      } else {
        console.error(`[${serviceName}] ❌ Port ${port} is occupied after ${maxRetries} attempts. Startup failed.`);
        process.exit(1);
      }
    } else {
      console.error(`[${serviceName}] ❌ Server error:`, err);
    }
  });

  const gracefulShutdown = (signal: string): Promise<void> => {
    return new Promise((resolve) => {
      if (isShuttingDown) return resolve();
      isShuttingDown = true;
      isReady = false;

      console.log(`[${serviceName}] Shutdown initiated (signal: ${signal})`);

      intervals.forEach((timer) => timer && clearInterval(timer));
      extraStops.forEach((stop) => {
        try { if (typeof stop === 'function') stop(); } catch {}
      });

      if (typeof (server as any).closeIdleConnections === 'function') {
        (server as any).closeIdleConnections();
      }
      if (typeof (server as any).closeAllConnections === 'function') {
        (server as any).closeAllConnections();
      }

      if (socketIO) {
        try {
          socketIO.close();
          console.log(`[${serviceName}] Socket.IO server closed`);
        } catch {}
      }

      const drain = async () => {
        console.log(`[${serviceName}] HTTP server closed`);

        for (const q of queues) {
          if (q && typeof q.close === 'function') {
            try { await q.close(); } catch {}
          }
        }

        if (pgPool && typeof pgPool.end === 'function') {
          try {
            await pgPool.end();
            console.log(`[${serviceName}] ${poolClosedMessage}`);
          } catch (err: any) {
            console.error(`[${serviceName}] ${poolCloseErrorMessage}`, err?.message);
          }
        }

        console.log(`[${serviceName}] Shutdown complete`);
        resolve();
      };

      if (closeOnlyIfListening && !server.listening) {
        resolve();
      } else {
        server.close(drain);
      }

      setTimeout(() => {
        console.error(`[${serviceName}] ⚠️ Force exit triggered after timeout`);
        process.exit(1);
      }, 5000).unref();
    });
  };

  const registerSignal = (signal: LifecycleSignal, handler: () => void) => {
    if (signalListenerOnce) {
      process.once(signal, handler);
    } else {
      process.on(signal, handler);
    }
  };

  if (signals.includes('SIGINT')) {
    registerSignal('SIGINT', () => {
      gracefulShutdown('SIGINT').then(() => {
        if (exitOnSignal) process.exit(0);
      });
    });
  }

  if (signals.includes('SIGTERM')) {
    registerSignal('SIGTERM', () => {
      gracefulShutdown('SIGTERM').then(() => {
        if (exitOnSignal) process.exit(0);
      });
    });
  }

  if (signals.includes('SIGUSR2')) {
    process.once('SIGUSR2', () => {
      gracefulShutdown('SIGUSR2').then(() => {
        if (reraiseSigusr2) process.kill(process.pid, 'SIGUSR2');
      });
    });
  }

  if (onUncaughtException !== 'none') {
    process.on('uncaughtException', (err) => {
      console.error(`[${serviceName}] ${crashMarker} Uncaught Exception:`, err);
      if (onUncaughtException === 'log') return;
      gracefulShutdown('uncaughtException').then(() => process.exit(1));
    });
  }

  if (onUnhandledRejection !== 'none') {
    process.on('unhandledRejection', (reason) => {
      console.error(`[${serviceName}] ${crashMarker} Unhandled Rejection:`, reason);
      if (onUnhandledRejection === 'log') return;
      gracefulShutdown('unhandledRejection').then(() => process.exit(1));
    });
  }
}
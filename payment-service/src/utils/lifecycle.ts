// ponytail: the lifecycle mechanics live in @bharatclap/shared — this file
// keeps only the payment-service shutdown policy so the behaviour is unchanged.
import {
  setupLifecycle as setupSharedLifecycle,
  isServiceReady,
  type LifecycleOptions as SharedLifecycleOptions,
} from '@bharatclap/shared';

export type LifecycleOptions = SharedLifecycleOptions;
export { isServiceReady };

export const setupLifecycle = (options: LifecycleOptions): void => {
  setupSharedLifecycle({
    ...options,
    signals: ['SIGINT', 'SIGTERM'],
    exitOnSignal: false,
    onUncaughtException: 'none',
    onUnhandledRejection: 'none',
    poolClosedMessage: 'PostgreSQL connection pool closed',
  });
};
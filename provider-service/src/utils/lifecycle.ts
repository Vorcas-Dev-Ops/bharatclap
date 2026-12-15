// ponytail: the lifecycle mechanics live in @bharatclap/shared — this file
// keeps only the provider-service shutdown policy so the behaviour is unchanged.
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
    setupOnce: true,
    closeOnlyIfListening: true,
    rebindChecksListening: true,
    signalListenerOnce: true,
    poolClosedMessage: 'PostgreSQL connection pool closed',
  });
};
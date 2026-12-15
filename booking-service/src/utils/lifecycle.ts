// ponytail: the lifecycle mechanics live in @bharatclap/shared — this file
// keeps only the booking-service shutdown policy so the behaviour is unchanged.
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
    signals: ['SIGINT', 'SIGTERM'],
    signalListenerOnce: true,
    onUnhandledRejection: 'log',
    crashMarker: '💥',
  });
};
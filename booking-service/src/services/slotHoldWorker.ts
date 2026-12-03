import { SlotHoldService } from './slotHoldService';

/**
 * Closes slot reservations whose payment window has elapsed.
 *
 * Runs on a short interval because a hold that is not released promptly blocks
 * the partner's slot for everyone else.
 */

let workerInterval: NodeJS.Timeout | null = null;
let running = false;

export const processExpiredSlotHolds = async (): Promise<number> => {
  if (running) return 0;
  running = true;
  try {
    return await SlotHoldService.sweepExpiredHolds();
  } catch (err: any) {
    console.error('[SLOT HOLD WORKER] sweep failed:', err.message);
    return 0;
  } finally {
    running = false;
  }
};

export const startSlotHoldWorker = (intervalMs: number = 30000): void => {
  if (workerInterval) return;
  console.log('[SLOT HOLD WORKER] 🚀 Started slot hold expiry worker (30s interval)');
  processExpiredSlotHolds().catch(() => {});

  workerInterval = setInterval(() => {
    processExpiredSlotHolds().catch(() => {});
  }, intervalMs);
};

export const stopSlotHoldWorker = (): void => {
  if (workerInterval) {
    clearInterval(workerInterval);
    workerInterval = null;
  }
};

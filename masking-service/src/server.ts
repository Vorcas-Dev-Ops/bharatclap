import dotenv from "dotenv";
dotenv.config();

import app from "./app";
import { connectDB } from "./config/db";
import redis from "./config/redis";
import { startMaskingScheduler } from "./services/masking.scheduler";
import { getProvider } from "./services/masking.service";
import { validateEnv } from '@bharatclap/shared';

// Fail fast on an invalid environment: an unknown NODE_ENV, a container that
// does not state one, or the mock telephony driver in production must abort
// the boot instead of silently running with development behaviour.
validateEnv({ serviceName: 'masking-service', usesTelephony: true });

let scheduler: { interval: NodeJS.Timeout; stop: () => void } | null = null;

const start = async () => {
  try {
    await connectDB();
  } catch (err: any) {
    // Fatal: every webhook and app route needs the masking schema
    console.error('[MASKING-SERVICE] ❌ Database unreachable, exiting:', err.message);
    process.exit(1);
  }

  // Eagerly build the telephony provider so a production misconfiguration
  // (mock driver, missing Exotel creds) fails at boot, not on the first call.
  getProvider();

  const PORT = Number(process.env.PORT) || 5009;

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`[MASKING-SERVICE] 🚀 Masking Service listening on Port ${PORT}`);
    scheduler = startMaskingScheduler();
  });

  const shutdown = (signal: string) => {
    console.log(`[MASKING-SERVICE] ${signal} received, shutting down gracefully`);
    if (scheduler) scheduler.stop();
    server.close(async () => {
      try {
        await redis.quit();
      } catch {}
      process.exit(0);
    });
    // Hard exit if connections refuse to drain
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
};

start().catch((err) => {
  console.error('[MASKING-SERVICE] Fatal startup error:', err);
  process.exit(1);
});

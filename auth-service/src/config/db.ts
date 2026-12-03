import { equalJitterDelayMs, getPgPool, sleep } from '@bharatclap/shared';

/**
 * Jittered exponential backoff for the startup connection retry.
 *
 * Every service starts at the same moment, so a fixed delay would make them
 * all reconnect to Postgres in lockstep. The value is memoised per attempt so
 * the logged delay is the delay that is actually waited.
 */
const connectBackoffCache = new Map<number, number>();
const connectBackoffMs = (attempt: number, baseMs: number): number => {
  const cached = connectBackoffCache.get(attempt);
  if (cached !== undefined) return cached;
  const value = equalJitterDelayMs(attempt - 1, baseMs, baseMs * 8);
  connectBackoffCache.set(attempt, value);
  return value;
};
import { Pool } from 'pg';

let pool: Pool;

export const connectDB = async (retries = 5, delayMs = 1500): Promise<Pool> => {
  pool = getPgPool();
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await pool.query('SELECT current_database(), version();');
      console.log(`[AUTH-SERVICE] ✅ PostgreSQL Connected: ${res.rows[0].current_database}`);
      return pool;
    } catch (error: any) {
      if (attempt === retries) {
        console.error(`[AUTH-SERVICE] ❌ PostgreSQL Connection Error: ${error.message}`);
        throw error;
      }
      console.warn(`[AUTH-SERVICE] ⚠️ PostgreSQL connection attempt ${attempt}/${retries} failed (${error.message}). Retrying in ${connectBackoffMs(attempt, delayMs)}ms...`);
      await sleep(connectBackoffMs(attempt, delayMs));
    }
  }
  return pool;
};

export const getDb = (): Pool => {
  if (!pool) {
    pool = getPgPool();
  }
  return pool;
};

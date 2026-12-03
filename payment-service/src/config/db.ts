import { Pool } from 'pg';
import { createPgPool, equalJitterDelayMs, sleep } from '@bharatclap/shared';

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

let pool: Pool;

export const connectDB = async (retries = 5, delayMs = 1500): Promise<Pool> => {
  if (!pool) {
    const rawConn = process.env.DATABASE_URL || process.env.PG_URI || 'postgresql://postgres:postgres@127.0.0.1:5432/bharatclap_migration_test';
    const connectionString = rawConn.replace('@localhost:', '@127.0.0.1:');
    pool = createPgPool({ connectionString });
  }
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const client = await pool.connect();
      const res = await client.query('SELECT current_database() AS db');
      client.release();
      console.log(`[PAYMENT-SERVICE] ✅ PostgreSQL Connected: ${res.rows[0].db}`);
      return pool;
    } catch (error: any) {
      if (attempt === retries) {
        console.error(`[PAYMENT-SERVICE] ❌ PostgreSQL Connection Error: ${error.message}`);
        throw error;
      }
      console.warn(`[PAYMENT-SERVICE] ⚠️ PostgreSQL connection attempt ${attempt}/${retries} failed (${error.message}). Retrying in ${connectBackoffMs(attempt, delayMs)}ms...`);
      await sleep(connectBackoffMs(attempt, delayMs));
    }
  }
  return pool;
};

export const getDb = (): Pool => {
  if (!pool) {
    const connectionString = process.env.DATABASE_URL || process.env.PG_URI || 'postgresql://postgres:postgres@localhost:5432/bharatclap_migration_test';
    pool = createPgPool({ connectionString });
  }
  return pool;
};

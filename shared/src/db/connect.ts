// ponytail: shared Postgres connection helpers.
//
// The startup connect/retry loop, the jittered backoff, the connection string
// resolution and the ACID transaction probe were copy-pasted into seven
// services. Only the service label and the env var priority differed, so the
// copies drifted: one service retried three times instead of five, some
// preferred PG_URI over DATABASE_URL while the others preferred DATABASE_URL,
// and the hard coded fallback URL was spelled out seven times.
//
// The mechanics now live here and each service keeps only its own policy:
// the env var priority, the service label and the default retry count.

import { Pool } from 'pg';
import { equalJitterDelayMs, sleep } from '../utils/backoff';
import { DEFAULT_PG_CONNECTION_STRING } from './pool';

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

export interface ResolvePgConnectionStringOptions {
  /** Env var names, in the order the service prefers them. */
  envPriority: readonly string[];
  /** Connection string used when none of the env vars is set. */
  fallback?: string;
}

/**
 * Resolve the Postgres connection string from the environment.
 *
 * The first env var that holds a value wins. The `localhost` rewrite is not
 * needed here: `createPgPool` already turns `@localhost:` into `@127.0.0.1:`,
 * which is why the service copies could spell the fallback with either host
 * without it making a difference.
 */
export const resolvePgConnectionString = (
  options: ResolvePgConnectionStringOptions
): string => {
  for (const name of options.envPriority) {
    const value = process.env[name];
    if (value) return value;
  }
  return options.fallback ?? DEFAULT_PG_CONNECTION_STRING;
};

/**
 * Open a client and read the name of the connected database.
 *
 * The client is released even when the query fails, so a broken connection
 * cannot leak a pool slot for every retry.
 */
export const probeDatabaseName = async (pool: Pool): Promise<string> => {
  const client = await pool.connect();
  try {
    const res = await client.query('SELECT current_database() AS db');
    return res.rows[0].db;
  } finally {
    client.release();
  }
};

export interface ConnectDbOptions {
  /** Service label used in the log lines, e.g. `BOOKING-SERVICE`. */
  serviceName: string;
  /** Returns the pool to connect to; the pool is created on first use. */
  getPool: () => Pool;
  /** Number of connection attempts before the error is rethrown. */
  retries?: number;
  /** Base delay of the jittered backoff between two attempts. */
  delayMs?: number;
  /** Probe used to verify the connection; defaults to `probeDatabaseName`. */
  probe?: (pool: Pool) => Promise<string>;
}

/**
 * Connect to Postgres and verify the connection, retrying with a jittered
 * backoff when the database is not up yet.
 */
export const connectDbWithRetry = async (options: ConnectDbOptions): Promise<Pool> => {
  const { serviceName, getPool } = options;
  const retries = options.retries ?? 5;
  const delayMs = options.delayMs ?? 1500;
  const probe = options.probe ?? probeDatabaseName;

  const pool = getPool();
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const db = await probe(pool);
      console.log(`[${serviceName}] ✅ PostgreSQL Connected: ${db}`);
      return pool;
    } catch (error: any) {
      if (attempt === retries) {
        console.error(`[${serviceName}] ❌ PostgreSQL Connection Error: ${error.message}`);
        throw error;
      }
      const delay = connectBackoffMs(attempt, delayMs);
      console.warn(
        `[${serviceName}] ⚠️ PostgreSQL connection attempt ${attempt}/${retries} failed (${error.message}). Retrying in ${delay}ms...`
      );
      await sleep(delay);
    }
  }
  return pool;
};

/**
 * Verify that the database can run an ACID transaction.
 *
 * A pool that accepts reads can still refuse writes, so the money paths check
 * this once at startup instead of discovering it on the first payout.
 */
export const verifyTransactionCapability = async (
  serviceName: string,
  getPool: () => Pool
): Promise<boolean> => {
  try {
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT 1');
      await client.query('COMMIT');
      console.log(`[${serviceName}] ✅ PostgreSQL ACID Transaction capability verified.`);
      return true;
    } catch (txErr) {
      await client.query('ROLLBACK');
      throw txErr;
    } finally {
      client.release();
    }
  } catch (err: any) {
    console.error(`[${serviceName}] ❌ Transaction check failed: ${err.message}`);
    return false;
  }
};
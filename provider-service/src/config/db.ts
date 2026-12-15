// ponytail: the connection mechanics live in @bharatclap/shared — this file
// keeps only the provider-service connection policy: the env var priority and
// the service label used in the log lines.
import { Pool } from 'pg';
import {
  connectDbWithRetry,
  createPgPool,
  resolvePgConnectionString,
  verifyTransactionCapability as sharedVerifyTransactionCapability,
} from '@bharatclap/shared';

let pool: Pool;

/** provider-service prefers PG_URI over DATABASE_URL. */
const ENV_PRIORITY = ['PG_URI', 'DATABASE_URL'];

const getPool = (): Pool => {
  if (!pool) {
    pool = createPgPool({
      connectionString: resolvePgConnectionString({ envPriority: ENV_PRIORITY }),
    });
  }
  return pool;
};

export const connectDB = async (retries = 5, delayMs = 1500): Promise<Pool> =>
  connectDbWithRetry({
    serviceName: 'PROVIDER-SERVICE',
    getPool,
    retries,
    delayMs,
  });

export const getDb = (): Pool => getPool();

export const verifyTransactionCapability = async (): Promise<boolean> =>
  sharedVerifyTransactionCapability('PROVIDER-SERVICE', getPool);
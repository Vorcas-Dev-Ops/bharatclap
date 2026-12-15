// ponytail: the connection mechanics live in @bharatclap/shared — this file
// keeps only the payment-service connection policy: the env var priority and
// the service label used in the log lines.
import { Pool } from 'pg';
import {
  connectDbWithRetry,
  createPgPool,
  resolvePgConnectionString,
} from '@bharatclap/shared';

let pool: Pool;

/** payment-service prefers DATABASE_URL over PG_URI. */
const ENV_PRIORITY = ['DATABASE_URL', 'PG_URI'];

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
    serviceName: 'PAYMENT-SERVICE',
    getPool,
    retries,
    delayMs,
  });

export const getDb = (): Pool => getPool();
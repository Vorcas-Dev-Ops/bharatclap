// ponytail: the connection mechanics live in @bharatclap/shared — this file
// keeps only the refund-service connection policy: the env var priority, the
// service label and the single attempt budget (the refund service never
// waited for a slow database to come up, it failed fast instead).
import { Pool } from 'pg';
import {
  connectDbWithRetry,
  createPgPool,
  resolvePgConnectionString,
} from '@bharatclap/shared';

let pool: Pool;

/** refund-service prefers DATABASE_URL over PG_URI. */
const ENV_PRIORITY = ['DATABASE_URL', 'PG_URI'];

const getPool = (): Pool => {
  if (!pool) {
    pool = createPgPool({
      connectionString: resolvePgConnectionString({ envPriority: ENV_PRIORITY }),
    });
  }
  return pool;
};

export const connectDB = async (retries = 1, delayMs = 1500): Promise<Pool> =>
  connectDbWithRetry({
    serviceName: 'REFUND-SERVICE',
    getPool,
    retries,
    delayMs,
  });

export const getDb = (): Pool => getPool();
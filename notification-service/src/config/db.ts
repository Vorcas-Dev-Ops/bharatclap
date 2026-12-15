// ponytail: the connection mechanics live in @bharatclap/shared — this file
// keeps only the notification-service connection policy: the env var priority,
// the service label and the shorter retry budget used in the log lines.
import { Pool } from 'pg';
import {
  connectDbWithRetry,
  createPgPool,
  resolvePgConnectionString,
} from '@bharatclap/shared';

let pool: Pool;

/** notification-service prefers DATABASE_URL over PG_URI. */
const ENV_PRIORITY = ['DATABASE_URL', 'PG_URI'];

const getPool = (): Pool => {
  if (!pool) {
    pool = createPgPool({
      connectionString: resolvePgConnectionString({ envPriority: ENV_PRIORITY }),
    });
  }
  return pool;
};

export const connectDB = async (retries = 3, delayMs = 1500): Promise<Pool> =>
  connectDbWithRetry({
    serviceName: 'NOTIFICATION-SERVICE',
    getPool,
    retries,
    delayMs,
  });

export const getDb = (): Pool => getPool();
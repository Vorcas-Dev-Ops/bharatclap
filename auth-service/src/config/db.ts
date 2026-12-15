// ponytail: the connection mechanics live in @bharatclap/shared — this file
// keeps only the auth-service connection policy: the shared pool, the service
// label and the probe query used to read the connected database.
import { Pool } from 'pg';
import { connectDbWithRetry, getPgPool } from '@bharatclap/shared';

let pool: Pool;

/** auth-service shares the pool owned by @bharatclap/shared. */
const getPool = (): Pool => {
  if (!pool) {
    pool = getPgPool();
  }
  return pool;
};

/** auth-service reads the database name from a plain pool query. */
const probeAuthDatabase = async (db: Pool): Promise<string> => {
  const res = await db.query('SELECT current_database(), version();');
  return res.rows[0].current_database;
};

export const connectDB = async (retries = 5, delayMs = 1500): Promise<Pool> =>
  connectDbWithRetry({
    serviceName: 'AUTH-SERVICE',
    getPool,
    retries,
    delayMs,
    probe: probeAuthDatabase,
  });

export const getDb = (): Pool => getPool();
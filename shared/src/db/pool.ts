import { Pool, PoolConfig } from 'pg';
import { instrumentPool, resolveSlowQueryThreshold } from './slowQuery';

let defaultPool: Pool | null = null;

/**
 * Postgres allows 100 connections by default and every service opens its own
 * pool. At the old per-service default of 20, the eight pool-owning services
 * could demand 180 backends and the database would start refusing
 * connections for everyone. The pool size therefore has to be a share of the
 * server budget, not a per-service choice.
 */
export const DEFAULT_PG_POOL_MAX = 8;

/**
 * Server-side statement timeout. It matches the api-gateway proxy timeout so
 * the database gives up at the same moment the client does, instead of the
 * client hanging on a query the server is still running (which would keep a
 * connection checked out for the whole overrun).
 */
export const DEFAULT_PG_STATEMENT_TIMEOUT_MS = 15000;

/** Client-side backstop, a little longer than the server-side timeout. */
export const DEFAULT_PG_QUERY_TIMEOUT_MS = 20000;

/**
 * Database used when nothing else is configured.
 *
 * ponytail: this literal was spelled out in every service copy of the
 * connection helper; it is the single source of truth now.
 */
export const DEFAULT_PG_DATABASE = 'bharatclap_migration_test';

/**
 * Fallback connection string for a local Postgres.
 *
 * ponytail: shared by every service that starts without DATABASE_URL or
 * PG_URI. The `localhost` variant the services used to spell out is the same
 * connection: `createPgPool` rewrites `@localhost:` to `@127.0.0.1:`.
 */
export const DEFAULT_PG_CONNECTION_STRING =
  `postgresql://postgres:postgres@127.0.0.1:5432/${DEFAULT_PG_DATABASE}`;

const DEFAULT_CONNECTION_TIMEOUT_MS = 15000;
const DEFAULT_IDLE_TIMEOUT_MS = 30000;

const envInt = (name: string, fallback: number): number => {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

/**
 * Best-effort service name, used to attribute slow queries and to log the
 * pool budget. Each service runs with its own directory as the working
 * directory, so the directory name is the service name.
 */
export const resolveServiceName = (): string => {
  if (process.env.SERVICE_NAME) return process.env.SERVICE_NAME;
  const cwd = process.cwd();
  const segment = cwd.split(/[\\/]/).filter(Boolean).pop();
  return segment || 'unknown-service';
};

export const createPgPool = (config?: PoolConfig): Pool => {
  let connectionString = config?.connectionString || process.env.DATABASE_URL || process.env.PG_URL || process.env.PG_URI;
  if (connectionString && connectionString.includes('@localhost:')) {
    connectionString = connectionString.replace('@localhost:', '@127.0.0.1:');
  }

  const poolConfig: PoolConfig = {
    ...(connectionString ? { connectionString } : {
      host: process.env.PG_HOST || '127.0.0.1',
      port: parseInt(process.env.PG_PORT || '5432', 10),
      user: process.env.PG_USER || 'postgres',
      password: process.env.PG_PASSWORD || 'postgres',
      database: process.env.PG_DATABASE || DEFAULT_PG_DATABASE,
    }),
    max: envInt('PG_POOL_MAX', DEFAULT_PG_POOL_MAX),
    idleTimeoutMillis: envInt('PG_POOL_IDLE_TIMEOUT_MS', DEFAULT_IDLE_TIMEOUT_MS),
    connectionTimeoutMillis: envInt('PG_CONNECTION_TIMEOUT_MS', DEFAULT_CONNECTION_TIMEOUT_MS),
    // Postgres aborts the statement itself, so the connection is released
    // instead of being held for the rest of a runaway query.
    statement_timeout: envInt('PG_STATEMENT_TIMEOUT_MS', DEFAULT_PG_STATEMENT_TIMEOUT_MS),
    query_timeout: envInt('PG_QUERY_TIMEOUT_MS', DEFAULT_PG_QUERY_TIMEOUT_MS),
    ...config,
    ...(connectionString ? { connectionString } : {}),
  };

  const pool = new Pool(poolConfig);
  pool.on('error', (err) => {
    console.error('[PG-POOL] Unexpected idle client error:', err.message);
  });

  const serviceName = resolveServiceName();
  console.log(
    `[PG-POOL] ${serviceName} max=${poolConfig.max} statement_timeout=${poolConfig.statement_timeout}ms ` +
    `(server budget is max_connections=${process.env.PG_MAX_CONNECTIONS || '100'} shared by every service)`
  );

  return instrumentPool(pool, {
    thresholdMs: resolveSlowQueryThreshold(),
    serviceName,
  });
};

export const getPgPool = (): Pool => {
  if (!defaultPool) {
    defaultPool = createPgPool();
  }
  return defaultPool;
};

export const closePgPool = async (): Promise<void> => {
  if (defaultPool) {
    await defaultPool.end();
    defaultPool = null;
  }
};
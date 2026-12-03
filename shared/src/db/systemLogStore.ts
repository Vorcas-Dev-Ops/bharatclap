import { getPgPool } from './pool';

/**
 * PostgreSQL-backed system log store.
 *
 * Written by shared `writeLog()` (fire-and-forget) and read by the internal
 * `/internal/logs` route. Replaces the former Mongoose `SystemLog` model, so no
 * service carries a MongoDB driver any more.
 *
 * Retention is a scheduled `logs.prune_system_logs()` call (30 days by default),
 * replacing the Mongo TTL index.
 */

export type LogLevel = 'info' | 'warn' | 'error';
export type LogCategory = 'system' | 'provider' | 'user';

export interface SystemLogEntry {
  level: LogLevel;
  category: LogCategory;
  service: string;
  message: string;
  error_code?: string | null;
  stack?: string | null;
  path?: string | null;
  method?: string | null;
  correlation_id?: string | null;
  meta?: Record<string, any> | null;
}

export interface SystemLogRow extends SystemLogEntry {
  id: string;
  created_at: Date;
}

export interface SystemLogQuery {
  category?: string;
  level?: string;
  service?: string;
  from?: string;
  to?: string;
  limit?: number;
  offset?: number;
}

export interface SystemLogPage {
  logs: SystemLogRow[];
  total: number;
}

const insertSql = `
  INSERT INTO logs.system_logs (
    level, category, service, message, error_code, stack, path, method, correlation_id, meta
  ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)
`;

/**
 * Write one row.
 *
 * Resolves to true when the row was written and false when the insert failed.
 * The failure is swallowed either way -- a log write must never fail the
 * request that triggered it -- but a caller that DOES care (the client-error
 * route) needs to know whether the report was actually stored.
 */
export const insertSystemLog = async (entry: SystemLogEntry): Promise<boolean> => {
  try {
    await getPgPool().query(insertSql, [
      entry.level,
      entry.category,
      entry.service,
      entry.message,
      entry.error_code ?? null,
      entry.stack ?? null,
      entry.path ?? null,
      entry.method ?? null,
      entry.correlation_id ?? null,
      JSON.stringify(entry.meta ?? {}),
    ]);
    return true;
  } catch (err: any) {
    // Logging a failed request must never fail the request itself.
    console.error('[SYSTEM-LOG] insert failed:', err?.message || err);
    return false;
  }
};

const buildFilters = (query: SystemLogQuery): { where: string; values: any[] } => {
  const conditions: string[] = [];
  const values: any[] = [];

  if (query.category) {
    values.push(query.category);
    conditions.push(`category = $${values.length}::text`);
  }
  if (query.level) {
    values.push(query.level);
    conditions.push(`level = $${values.length}::text`);
  }
  if (query.service) {
    values.push(query.service);
    conditions.push(`service = $${values.length}::text`);
  }
  if (query.from) {
    const parsed = new Date(query.from);
    if (!Number.isNaN(parsed.getTime())) {
      values.push(parsed.toISOString());
      conditions.push(`created_at >= $${values.length}::timestamptz`);
    }
  }
  if (query.to) {
    const parsed = new Date(query.to);
    if (!Number.isNaN(parsed.getTime())) {
      values.push(parsed.toISOString());
      conditions.push(`created_at <= $${values.length}::timestamptz`);
    }
  }

  return {
    where: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '',
    values,
  };
};

export const querySystemLogs = async (query: SystemLogQuery): Promise<SystemLogPage> => {
  const limit = Math.min(Math.max(Number(query.limit) || 50, 1), 200);
  const offset = Math.max(Number(query.offset) || 0, 0);
  const { where, values } = buildFilters(query);

  const listValues = [...values, limit, offset];
  const [rowsRes, countRes] = await Promise.all([
    getPgPool().query<SystemLogRow>(
      `SELECT id, level, category, service, message, error_code, stack, path, method,
              correlation_id, meta, created_at
         FROM logs.system_logs
         ${where}
        ORDER BY created_at DESC
        LIMIT $${listValues.length - 1} OFFSET $${listValues.length}`,
      listValues
    ),
    getPgPool().query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM logs.system_logs ${where}`,
      values
    ),
  ]);

  return {
    logs: rowsRes.rows,
    total: Number(countRes.rows[0]?.count || 0),
  };
};

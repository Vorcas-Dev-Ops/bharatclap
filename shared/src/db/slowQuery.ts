import { Pool } from 'pg';

export interface SlowQueryOptions {
  /** Queries slower than this are reported. */
  thresholdMs: number;
  /** Name used to attribute the query to a service in the log line. */
  serviceName: string;
  /** Sink for the report. Defaults to a console warning. */
  logger?: (line: string) => void;
}

const DEFAULT_SLOW_QUERY_MS = 1000;

const normalizeSql = (sql: string): string => sql.replace(/\s+/g, ' ').trim().slice(0, 500);

/**
 * Time every pool-level query and report the slow ones.
 *
 * The repository had no slow-query visibility at all, so "which queries are
 * slow" could only be guessed from table scan ratios. This measures the
 * queries the application actually sends.
 *
 * Only the pool's own `query` is instrumented. Queries issued through
 * `pool.connect()` clients (transactions, row locks) are not covered -- those
 * are lower volume and the statement_timeout in the pool configuration is what
 * bounds them.
 */
export const instrumentPool = (pool: Pool, options: SlowQueryOptions): Pool => {
  const thresholdMs = options.thresholdMs;
  const log = options.logger ?? ((line: string) => console.warn(line));
  const originalQuery: any = (pool.query as any).bind(pool);

  const report = (sql: string, durationMs: number, rowCount?: number, error?: any): void => {
    if (durationMs < thresholdMs) return;
    const errorSuffix = error ? ` error=${error?.message || error}` : '';
    log(
      `[PG-SLOW] ${options.serviceName} ${durationMs}ms rows=${rowCount ?? 'n/a'} ${normalizeSql(sql)}${errorSuffix}`
    );
  };

  (pool as any).query = (...args: any[]) => {
    const startedAt = Date.now();
    const sql = typeof args[0] === 'string' ? args[0] : (args[0]?.text ?? '');
    const callback = typeof args[args.length - 1] === 'function' ? args[args.length - 1] : undefined;

    // Callback form: the caller handles the result, so only time it.
    if (callback) {
      args[args.length - 1] = (err: any, result: any) => {
        report(sql, Date.now() - startedAt, result?.rowCount, err);
        callback(err, result);
      };
      return originalQuery(...args);
    }

    const promise = originalQuery(...args);
    // The handlers below must not rethrow: the rejection is delivered to the
    // caller through the returned promise, and rethrowing here would create a
    // second, unhandled rejection.
    promise.then(
      (result: any) => report(sql, Date.now() - startedAt, result?.rowCount),
      (error: any) => report(sql, Date.now() - startedAt, undefined, error)
    );
    return promise;
  };

  return pool;
};

export const resolveSlowQueryThreshold = (): number => {
  const raw = process.env.PG_SLOW_QUERY_MS;
  if (!raw) return DEFAULT_SLOW_QUERY_MS;
  const parsed = parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_SLOW_QUERY_MS;
};

/**
 * A Redis-backed rate-limit store for express-rate-limit v8.
 *
 * The default store keeps counters in process memory, so the effective limit
 * is multiplied by the number of replicas behind the load balancer: with three
 * replicas a "5 per 15 minutes" login limit becomes 15. This store keeps the
 * counters in Redis so the limit is the same everywhere.
 *
 * Two properties are deliberate:
 *
 * 1. Liveness is checked per request, never snapshotted at startup. A store
 *    bound to a client that was already dead at boot stays dead forever, and a
 *    store bound to a client that dies later hangs every request.
 * 2. The store fails open. Losing rate limiting for a few seconds during a
 *    Redis outage is recoverable; an endpoint that never answers is not.
 *
 * The implementation is dependency-free on purpose: node-redis and ioredis
 * expose the same `incr` / `expire` / `ttl` / `del` surface, so the store
 * works with either client and the shared package does not have to take a
 * dependency on a particular Redis driver.
 */

export interface RateLimitStoreOptions {
  /** A node-redis or ioredis client. */
  client: any;
  /** Key namespace. Must be unique per limiter instance. */
  prefix: string;
  /** Window length in milliseconds. Overwritten by express-rate-limit's init(). */
  windowMs?: number;
  /** Per-request liveness probe. Called on every increment. */
  isHealthy?: () => boolean;
  /** Deadline for a single Redis command. */
  commandTimeoutMs?: number;
  /** Sink for diagnostics. */
  logger?: (line: string) => void;
}

const DEFAULT_COMMAND_TIMEOUT_MS = 1000;

const withTimeout = <T>(promise: Promise<T>, ms: number, message: string): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); }
    );
  });

/**
 * Build a fresh store. express-rate-limit requires one store instance per
 * limiter, so this is a factory and not a singleton.
 */
export const createRedisRateLimitStore = (options: RateLimitStoreOptions): any => {
  const log = options.logger ?? ((line: string) => console.warn(line));
  const commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  let windowMs = options.windowMs ?? 60 * 1000;

  const windowSeconds = (): number => Math.max(1, Math.ceil(windowMs / 1000));

  const run = <T>(operation: () => Promise<T>): Promise<T> =>
    withTimeout(operation(), commandTimeoutMs, `redis rate-limit command timed out after ${commandTimeoutMs}ms`);

  const store: any = {
    // Counters live in Redis, not in this process.
    localKeys: false,
    prefix: options.prefix,
    init: (initOptions: any) => {
      if (typeof initOptions?.windowMs === 'number' && initOptions.windowMs > 0) {
        windowMs = initOptions.windowMs;
      }
    },
    increment: async (key: string) => {
      if (options.isHealthy && !options.isHealthy()) {
        return { totalHits: 0, resetTime: undefined };
      }
      const redisKey = `${options.prefix}${key}`;
      try {
        const totalHits: number = await run(() => options.client.incr(redisKey));
        if (totalHits === 1) {
          await run(() => options.client.expire(redisKey, windowSeconds()));
        } else {
          // A counter that lost its TTL would block the caller forever, so
          // repair it instead of trusting that INCR and EXPIRE never raced.
          const ttl: number = await run(() => options.client.ttl(redisKey));
          if (ttl < 0) {
            await run(() => options.client.expire(redisKey, windowSeconds()));
          }
        }
        const ttl: number = await run(() => options.client.ttl(redisKey));
        const resetTime = new Date(Date.now() + Math.max(ttl, 0) * 1000);
        return { totalHits, resetTime };
      } catch (error: any) {
        log(`[RATE-LIMIT] redis store failed, allowing request through: ${error?.message || error}`);
        return { totalHits: 0, resetTime: undefined };
      }
    },
    decrement: async () => {
      // The counter only ever grows within a window; there is nothing to undo.
    },
    resetKey: async (key: string) => {
      try {
        await run(() => options.client.del(`${options.prefix}${key}`));
      } catch (error: any) {
        log(`[RATE-LIMIT] redis resetKey failed: ${error?.message || error}`);
      }
    },
  };

  return store;
};

/**
 * Adapter for node-redis v4 clients: the offline queue has to be disabled, or
 * a dead Redis turns every command into an unbounded wait instead of an
 * error the store can fail open on.
 */
export const nodeRedisHealthProbe = (client: any): (() => boolean) => () => {
  try {
    return client?.isReady === true;
  } catch {
    return false;
  }
};

/** Adapter for ioredis clients. */
export const ioredisHealthProbe = (client: any): (() => boolean) => () => {
  try {
    return client?.status === 'ready';
  } catch {
    return false;
  }
};
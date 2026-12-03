/**
 * Circuit breaker for inter-service HTTP calls.
 *
 * A dependency that is down must not consume a request's whole timeout budget
 * on every call. Once a target has failed repeatedly the breaker opens and
 * calls fail fast until a half-open probe is allowed through.
 *
 * The state is per-process and per-target. That is intentional: the breaker
 * protects this process from a dead peer, it is not a cluster-wide quota.
 */

import { backoffDelayMs, sleep } from './backoff';

export interface CircuitBreakerOptions {
  /** Consecutive failures before the breaker opens. */
  failureThreshold?: number;
  /** How long the breaker stays open before a probe is allowed. */
  openMs?: number;
  /** Base delay for the retry backoff. */
  retryBaseMs?: number;
  /** Maximum number of retries for a retryable failure. */
  maxRetries?: number;
  /** Methods that may be retried. Defaults to the idempotent ones. */
  retryableMethods?: string[];
}

export class CircuitOpenError extends Error {
  readonly code = 'CIRCUIT_OPEN';
  constructor(readonly target: string) {
    super(`Circuit is open for ${target}`);
    this.name = 'CircuitOpenError';
  }
}

interface BreakerState {
  failures: number;
  openUntil: number;
  halfOpenInFlight: boolean;
}

const DEFAULT_FAILURE_THRESHOLD = 5;
const DEFAULT_OPEN_MS = 15000;
const DEFAULT_RETRY_BASE_MS = 100;
const DEFAULT_MAX_RETRIES = 1;
const DEFAULT_RETRYABLE_METHODS = ['get', 'head', 'options'];

const RETRYABLE_STATUS = new Set([502, 503, 504]);

/** Read a positive integer from the environment, falling back when unset or invalid. */
const envInt = (name: string, fallback: number): number => {
  const raw = process.env[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const parsed = Number.parseInt(String(raw), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
};

const state = new Map<string, BreakerState>();

const stateFor = (key: string): BreakerState => {
  let current = state.get(key);
  if (!current) {
    current = { failures: 0, openUntil: 0, halfOpenInFlight: false };
    state.set(key, current);
  }
  return current;
};

const isOpen = (key: string): boolean => {
  const current = state.get(key);
  if (!current) return false;
  if (current.openUntil === 0) return false;
  if (Date.now() < current.openUntil) return true;
  // The open window elapsed: allow exactly one probe through.
  if (current.halfOpenInFlight) return true;
  current.halfOpenInFlight = true;
  current.openUntil = Date.now() + 1000;
  return false;
};

/**
 * True when the breaker is currently rejecting traffic, without the
 * half-open side effect of `isOpen`. Used to decide whether a retry is still
 * worth attempting after a failure.
 */
const isRejecting = (key: string): boolean => {
  const current = state.get(key);
  if (!current) return false;
  return current.openUntil !== 0 && Date.now() < current.openUntil;
};

const recordSuccess = (key: string): void => {
  state.set(key, { failures: 0, openUntil: 0, halfOpenInFlight: false });
};

const recordFailure = (key: string, threshold: number, openMs: number): void => {
  const current = stateFor(key);
  current.failures += 1;
  current.halfOpenInFlight = false;
  if (current.failures >= threshold) {
    current.openUntil = Date.now() + openMs;
    current.failures = 0;
  }
};

const targetKeyFor = (url: string, fallback: string): string => {
  try {
    return new URL(url).origin;
  } catch {
    return fallback;
  }
};

const statusOf = (error: any): number | undefined => {
  const status = error?.response?.status;
  return typeof status === 'number' ? status : undefined;
};

/**
 * Install the breaker and a bounded retry on an axios instance.
 *
 * The client is typed as `any` on purpose: the shared package does not depend
 * on axios, so this helper works with any client that exposes the axios
 * interceptor API.
 */
export const installCircuitBreaker = (
  client: any,
  options: CircuitBreakerOptions & { serviceName?: string } = {}
): void => {
  const failureThreshold = options.failureThreshold ?? envInt('CIRCUIT_BREAKER_FAILURE_THRESHOLD', DEFAULT_FAILURE_THRESHOLD);
  const openMs = options.openMs ?? envInt('CIRCUIT_BREAKER_OPEN_MS', DEFAULT_OPEN_MS);
  const retryBaseMs = options.retryBaseMs ?? envInt('CIRCUIT_BREAKER_RETRY_BASE_MS', DEFAULT_RETRY_BASE_MS);
  const maxRetries = options.maxRetries ?? envInt('CIRCUIT_BREAKER_MAX_RETRIES', DEFAULT_MAX_RETRIES);
  const retryableMethods = (options.retryableMethods ?? DEFAULT_RETRYABLE_METHODS).map((m) => m.toLowerCase());
  const serviceName = options.serviceName ?? 'service';

  client.interceptors.request.use((config: any) => {
    const key = targetKeyFor(config?.url ?? '', serviceName);
    config.__circuitKey = key;
    // Only seed the attempt counter. A retried request carries the counter
    // forward, so resetting it here would make the retry loop never end.
    if (typeof config.__circuitAttempt !== 'number') {
      config.__circuitAttempt = 0;
    }

    if (isOpen(key)) {
      throw new CircuitOpenError(key);
    }
    return config;
  });

  client.interceptors.response.use(
    (response: any) => {
      if (response?.config?.__circuitKey) {
        recordSuccess(response.config.__circuitKey);
      }
      return response;
    },
    async (error: any) => {
      // The breaker already rejected this request. There is no config to
      // retry with, and retrying would loop forever.
      if (error instanceof CircuitOpenError) {
        return Promise.reject(error);
      }

      const config = error?.config;
      if (!config) {
        return Promise.reject(error);
      }

      const key = config.__circuitKey ?? serviceName;
      const status = statusOf(error);
      const method = (config.method ?? 'get').toLowerCase();
      const attempt = (config.__circuitAttempt ?? 0) + 1;

      if (status !== undefined && status < 500) {
        // The peer answered: it is alive, so this is an application error.
        recordSuccess(key);
        return Promise.reject(error);
      }

      recordFailure(key, failureThreshold, openMs);

      // The breaker just opened for this target. Failing fast now is the
      // whole point of the breaker, so the original cause is reported as-is.
      if (isRejecting(key)) {
        return Promise.reject(error);
      }

      const canRetry = method === 'post' ? false : retryableMethods.includes(method);
      if (!canRetry || attempt > maxRetries) {
        return Promise.reject(error);
      }

      config.__circuitAttempt = attempt;
      await sleep(backoffDelayMs(attempt - 1, retryBaseMs));
      return client.request(config);
    }
  );
};

/**
 * Functional breaker for callers that do not use axios.
 * Mirrors the previous admin-service helper so it can be reused directly.
 */
export const executeWithCircuitBreaker = async <T>(
  target: string,
  requestFn: () => Promise<T>,
  options: CircuitBreakerOptions & { fallbackValue?: T } = {}
): Promise<T> => {
  const failureThreshold = options.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD;
  const openMs = options.openMs ?? DEFAULT_OPEN_MS;
  const fallbackValue = options.fallbackValue as T;

  if (isOpen(target)) {
    return fallbackValue;
  }

  try {
    const result = await requestFn();
    recordSuccess(target);
    return result;
  } catch (error) {
    recordFailure(target, failureThreshold, openMs);
    throw error;
  }
};
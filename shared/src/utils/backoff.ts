/**
 * Backoff helpers for retry loops.
 *
 * A retry loop without jitter turns a partial outage into a synchronised
 * stampede: everything that failed at the same instant retries at the same
 * instant, so a recovering peer is hit by the whole herd at once and stays
 * down. Every delay produced here therefore carries randomness.
 */

/** Full jitter: a uniform delay in [0, ceiling). */
export const backoffDelayMs = (attempt: number, baseMs: number): number => {
  const ceiling = baseMs * Math.pow(2, Math.max(0, attempt));
  return Math.floor(Math.random() * ceiling);
};

/**
 * Equal jitter: a uniform delay in [ceiling/2, ceiling).
 *
 * The floor keeps a retry from firing immediately after the previous attempt.
 * That matters on the money paths, where an instant retry is an instant second
 * charge attempt, and on the startup paths, where every service wakes at the
 * same moment and would otherwise reconnect in lockstep.
 *
 * `capMs` bounds the exponential growth so a long outage does not push the
 * next attempt hours into the future.
 */
export const equalJitterDelayMs = (attempt: number, baseMs: number, capMs?: number): number => {
  const raw = baseMs * Math.pow(2, Math.max(0, attempt));
  const ceiling = capMs && capMs > 0 ? Math.min(raw, capMs) : raw;
  if (ceiling <= 0) return 0;
  const half = Math.floor(ceiling / 2);
  return half + Math.floor(Math.random() * half);
};

/** Promise-based delay. */
export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));
/**
 * Retry policy for transient gateway failures.
 *
 * The gateway answers a failed proxy with a code that says what actually
 * happened:
 *
 *   UPSTREAM_UNREACHABLE - the upstream never received the request. The
 *                           connection was refused or the host was
 *                           unreachable, so nothing ran downstream and the
 *                           request may be repeated safely -- including a
 *                           mutation.
 *   UPSTREAM_TIMEOUT     - the upstream was reached but did not answer in
 *                           time. It may already have processed the request,
 *                           so it is NOT repeated.
 *   UPSTREAM_ERROR       - any other transport failure.
 *
 * A bare 502/503/504 carries no such guarantee, so only idempotent requests
 * are repeated on one. Repeating a mutation that may already have been
 * processed would double charge, double book or double create.
 */

/** Upper bound on how many times a single request is repeated. */
export const MAX_GATEWAY_RETRIES = 2;

/**
 * True when the gateway states that the upstream never received the request.
 */
export const isNeverDeliveredError = (error: any): boolean => {
  const data = error?.response?.data;
  if (!data) return false;
  return (
    data.retryable === true ||
    data.code === 'UPSTREAM_UNREACHABLE' ||
    data.errorCode === 'UPSTREAM_UNREACHABLE'
  );
};

/**
 * True when the failed request is worth repeating.
 */
export const isRetryableGatewayFailure = (error: any): boolean => {
  const status = error?.response?.status;
  if (![502, 503, 504].includes(status)) return false;
  const method = error?.config?.method?.toLowerCase();
  return method === 'get' || isNeverDeliveredError(error);
};

/**
 * Jittered exponential backoff for the transient-failure retry.
 *
 * Without the randomness every tab that saw the 503 at the same moment
 * retries at the same moment, so the recovering backend is hit by the whole
 * fleet at once. The floor keeps a retry from firing instantly.
 */
export const retryDelayMs = (attempt: number, baseMs: number): number => {
  const ceiling = baseMs * Math.pow(2, Math.max(0, attempt - 1));
  const half = Math.floor(ceiling / 2);
  return half + Math.floor(Math.random() * half);
};

/**
 * Repeats a failed request when the failure is transient, and reports how
 * many attempts have been made on the request config.
 */
export const shouldRetryRequest = (error: any): boolean => {
  const config = error?.config;
  if (!config) return false;
  if (!isRetryableGatewayFailure(error)) return false;
  return (config._retryCount || 0) < MAX_GATEWAY_RETRIES;
};

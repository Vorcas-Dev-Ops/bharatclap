/**
 * The HTTP methods that change state.
 *
 * The admin BFF rate limiter, the admin idempotency guard, the API gateway's
 * CSRF check, the gateway's cookie-auth check and the shared cookie-auth
 * helper each carried their own copy of this list.
 */

/** Every method that mutates state. */
export const MUTATING_HTTP_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'] as const;

export type MutatingHttpMethod = (typeof MUTATING_HTTP_METHODS)[number];

/** True when the method is one that changes state. */
export const isMutatingHttpMethod = (method?: string | null): boolean =>
  (MUTATING_HTTP_METHODS as readonly string[]).includes(String(method ?? '').toUpperCase());
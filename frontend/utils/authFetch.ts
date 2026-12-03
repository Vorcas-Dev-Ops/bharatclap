"use client";
/**
 * authFetch — the explicit name for the shared API request.
 *
 * This module used to be a second, independent implementation of the session
 * contract: it attached the bearer token, sent the cookie, refreshed on a 401
 * and retried. The axios client had its own copy of that logic, and about a
 * hundred bare `fetch()` calls had none of it at all.
 *
 * There is now ONE implementation, in `utils/httpClient.ts`, and this file is
 * just its alias. Keeping the name means the ~120 existing call sites keep
 * working unchanged while there is only one place where the session rules
 * live.
 *
 * The rules, for the record:
 *   1. The in-memory access token is attached as a bearer header.
 *   2. The httpOnly session cookie is sent (credentials: 'include').
 *   3. `X-Requested-With` marks the request as script-initiated, which the
 *      gateway requires for a cookie-authenticated mutation.
 *   4. On a 401 the session is refreshed once and the request is replayed.
 *   5. If the refresh fails the user is signed out centrally.
 *
 * The token is never read from localStorage: the persistent session lives in
 * the httpOnly `access_token` cookie, so a request authenticated by the cookie
 * carries no readable token at all.
 */

export { apiFetch as authFetch } from '@/utils/httpClient';
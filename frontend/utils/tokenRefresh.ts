"use client";

/**
 * The ONE session-refresh routine.
 *
 * The browser had two HTTP stacks (the fetch wrapper and the axios client) and
 * each one grew its own 401 handling. They drifted: the axios path refreshed
 * through a queue, the fetch path through a cached promise, and the two did not
 * agree on what "the session is dead" means. Both stacks now call the routine
 * below, so a refresh happens exactly once per burst of 401s no matter which
 * stack issued the request, and a dead session always ends in the same sign-out.
 *
 * The refresh is a plain `fetch` rather than an axios call so this module has
 * no dependency on `config/api` — otherwise the axios client and this helper
 * would import each other in a cycle.
 */

import { authLog, getIsLoggingOut, setAuthState } from '@/utils/auth';
import { getSessionToken } from '@/utils/sessionToken';

/** The in-flight refresh, so concurrent 401s share ONE network call. */
let refreshPromise: Promise<string | null> | null = null;

/**
 * Refresh the session and return the new in-memory access token.
 *
 * `baseUrl` is the API root the caller's stack talks to (the gateway origin).
 * It is passed in rather than imported so this module stays free of any
 * dependency on the HTTP client it serves.
 *
 * Returns `null` when the session could not be refreshed — the caller is then
 * expected to treat the session as dead and sign the user out.
 */
export const refreshSessionToken = (baseUrl: string): Promise<string | null> => {
  if (getIsLoggingOut()) {
    authLog('Logout in progress, skipping token refresh attempt');
    return Promise.resolve(null);
  }

  if (refreshPromise) return refreshPromise;

  refreshPromise = (async (): Promise<string | null> => {
    try {
      const res = await fetch(`${baseUrl}/users/refresh`, {
        method: 'POST',
        headers: {
          'X-Requested-With': 'XMLHttpRequest',
          'X-Client': 'web',
        },
        credentials: 'include',
      });

      if (!res.ok) {
        authLog('Token refresh endpoint responded with status:', res.status);
        return null;
      }

      const data = await res.json().catch(() => ({}));
      if (getIsLoggingOut()) {
        return null;
      }

      authLog('Token refresh successful');
      const token = data?.token || data?.accessToken;
      if (token) {
        // Keep the in-memory copy fresh. The server has already rotated the
        // httpOnly cookie; nothing is written to script-readable storage.
        setAuthState(token);
      }
      return token || 'cookie_refreshed';
    } catch (err: any) {
      authLog('Token refresh request error:', err?.message);
      return null;
    } finally {
      refreshPromise = null;
    }
  })();

  return refreshPromise;
};

/**
 * The Authorization header a replayed request has to carry.
 *
 * Empty when there is no in-memory token: the request is then authenticated by
 * the httpOnly cookie alone, which is the normal state after a reload.
 */
export const authorizationHeader = (): Record<string, string> => {
  const token = getSessionToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
};
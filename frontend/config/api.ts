import axios from 'axios';
import { handleAuthenticationFailure, getIsLoggingOut } from '@/utils/auth';
import { getSessionToken } from '@/utils/sessionToken';
import { API_BASE } from '@/utils/apiBase';
import { retryDelayMs, shouldRetryRequest } from '@/utils/gatewayRetry';

// Check if we are in a browser environment
const isBrowser = typeof window !== "undefined";

declare module 'axios' {
  export interface AxiosRequestConfig {
    silent?: boolean;
    /** Marks a request that already survived one 401 replay. */
    _authRetry?: boolean;
    /** Counts how often a transient gateway error was replayed. */
    _retryCount?: number;
  }
}

// Server-side only: SSR and route handlers need an absolute gateway URL.
// API_GATEWAY_INTERNAL_URL is deliberately NOT a NEXT_PUBLIC_ variable -- anything
// NEXT_PUBLIC_ is inlined into the browser bundle, and the browser may only know
// the same-origin gateway path (utils/apiBase.ts). No loopback default: a missing
// value has to be visible, not quietly pointed at a developer machine.
const GATEWAY_INTERNAL_URL = process.env.API_GATEWAY_INTERNAL_URL || '';

if (!isBrowser && !GATEWAY_INTERNAL_URL) {
  console.error(
    '[config/api] API_GATEWAY_INTERNAL_URL is unset. Server-side API calls cannot resolve a relative "/api" path -- set it to the gateway origin (e.g. http://api-gateway:5000).'
  );
}

// "" on the client, so `${BACKEND_URL}/uploads/x.jpg` stays a relative URL that the
// next.config /uploads rewrite (or the edge proxy in front of the app) resolves.
export const BACKEND_URL = isBrowser ? '' : GATEWAY_INTERNAL_URL;
export const API_URL = isBrowser
  ? API_BASE
  : (GATEWAY_INTERNAL_URL ? `${GATEWAY_INTERNAL_URL}/api` : API_BASE);

// Shared axios instance with sensible defaults (15s request timeout)
export const apiClient = axios.create({
  baseURL: API_URL,
  timeout: 15000,
  // The browser session lives in the httpOnly `access_token` cookie, so every
  // request has to carry it (required when the API is on another origin).
  withCredentials: true,
  headers: {
    'Content-Type': 'application/json',
    // Marks the request as script-initiated. Cookie-authenticated mutations
    // are rejected without it, so it must be present on every call.
    'X-Requested-With': 'XMLHttpRequest',
  },
});

// Attach the in-memory access token to every request. The persistent session
// is the httpOnly cookie; this only shortens the window where a page reload
// has to wait for a cookie round-trip.
apiClient.interceptors.request.use((config) => {
  // The axios baseURL already carries the '/api' prefix (utils/apiBase.ts exports
  // API_BASE, which always ends in '/api'). Call sites are allowed to spell the
  // full path themselves -- `${API_URL}/locations` is one of the two shapes
  // utils/apiBase.ts documents -- and axios then joined that '/api/...' path onto
  // the '/api' baseURL, producing '/api/api/locations'. The gateway has no such
  // route, so every one of those calls came back 404:
  //   GET  /api/api/locations      -> location filter always empty
  //   GET  /api/api/categories     -> service filter always empty
  //   GET  /api/api/sub-services   -> "No Services" on every partner row
  //   PUT  /api/api/users/:id      -> admin partner edits silently dropped
  // The prefix is stripped here, once, so both URL shapes resolve to the same
  // request. Absolute URLs are left alone: axios ignores the baseURL for those,
  // and in production API_URL is absolute, so `${API_URL}/x` is already correct.
  if (typeof config.url === 'string' && config.url.startsWith('/api/')) {
    config.url = config.url.slice('/api'.length);
  } else if (config.url === '/api') {
    config.url = '/';
  }

  if (isBrowser) {
    if (getIsLoggingOut()) {
      return config;
    }
    const token = getSessionToken();
    if (token) {
      config.headers.Authorization = `Bearer ${token}`;
    }
  }
  return config;
});

import { normalizeApiError } from '@/utils/errorNormalizer';
import { refreshSessionToken } from '@/utils/tokenRefresh';

// Handle global API response errors (401, 403, 408, 500, 503)
apiClient.interceptors.response.use(
  (response) => response,
  async (error) => {
    const config = error.config;
    const status = error.response?.status;
    const requestUrl = String(config?.url || '');

    // Session expiry: refresh once, then replay the original request.
    //
    // This is the behaviour the bare `axios` module used to provide through
    // components/common/AxiosInterceptor.tsx. Now that every call goes through
    // this one instance, the refresh lives here and the legacy component is
    // gone — there is a single place where a 401 is turned into a fresh token.
    //
    // `utils/tokenRefresh.ts` owns the "one refresh per burst" rule, so ten
    // parallel 401s produce one refresh call, not ten.
    if (status === 401 && config && !config._authRetry && !requestUrl.includes('/users/refresh')) {
      config._authRetry = true;
      const refreshed = await refreshSessionToken(API_URL);
      if (refreshed) {
        const token = getSessionToken();
        if (token && config.headers) {
          config.headers.Authorization = `Bearer ${token}`;
        }
        return apiClient(config);
      }
      // The session is genuinely dead — sign the user out instead of letting
      // the caller retry against a session that no longer exists.
      if (isBrowser) {
        handleAuthenticationFailure('Token refresh failed');
      }
      return Promise.reject(error);
    }

    // Transient service startup/restart retry. The policy (and the reasoning
    // behind it) lives in utils/gatewayRetry.ts.
    if (shouldRetryRequest(error) && config) {
      config._retryCount = (config._retryCount || 0) + 1;
      const delayMs = retryDelayMs(config._retryCount, 800);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return apiClient(config);
    }

    const normalized = normalizeApiError(error);
    if (error) {
      error.normalized = normalized;
      error.userMessage = normalized.userMessage;
    }

    if (isBrowser) {
      const message: string = error.response?.data?.message || '';

      if (status === 401) {
        console.warn('[API 401 UNAUTHORIZED]', normalized.userMessage);
      } else if (status === 403) {
        console.warn('[API 403 FORBIDDEN]', normalized.userMessage);
      } else if (status === 503) {
        console.warn('[API 503 SERVICE UNAVAILABLE]', normalized.userMessage);
      } else if (status === 504) {
        console.warn('[API 504 UPSTREAM TIMEOUT]', message || normalized.userMessage);
      }
    }
    return Promise.reject(error);
  }
);

"use client";

/**
 * The ONE fetch implementation.
 *
 * The frontend talked to the API through three different stacks: the axios
 * client, the `authFetch` wrapper, and about a hundred bare `fetch()` calls.
 * The bare calls were the dangerous ones — they sent no session cookie on a
 * cross-origin gateway, no `X-Requested-With` header (the gateway rejects a
 * cookie-authenticated mutation without it), and no bearer token, and they
 * never recovered from a 401.
 *
 * Rather than rewriting a hundred call sites by hand, the browser's `fetch` is
 * patched once at start-up so that every request aimed at the API goes through
 * this function. The patch only touches requests that target the API gateway;
 * everything else (geocoding, document previews, payment SDKs) is left exactly
 * as it was.
 *
 * `utils/authFetch.ts` is a thin alias over this module, so the explicit
 * wrapper and the implicit patch share one implementation — including the
 * 401 refresh, which is deduplicated in `utils/tokenRefresh.ts`.
 */

import { API_BASE } from '@/utils/apiBase';
import { getSessionToken } from '@/utils/sessionToken';
import { refreshSessionToken } from '@/utils/tokenRefresh';
import { authLog, handleAuthenticationFailure } from '@/utils/auth';

/** Methods that may be replayed after a refresh (no request body to rewind). */
const REPLAYABLE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * The browser's original `fetch`.
 *
 * The patch replaces `window.fetch`, so every call inside this module has to
 * go through the captured original — calling the patched one would recurse.
 */
let nativeFetch: typeof fetch | null = null;

const rawFetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
  (nativeFetch ?? fetch)(input, init);

export const requestUrl = (input: RequestInfo | URL): string => {
  if (typeof input === 'string') return input;
  if (typeof URL !== 'undefined' && input instanceof URL) return input.toString();
  if (typeof Request !== 'undefined' && input instanceof Request) return input.url;
  return String(input ?? '');
};

/**
 * True when a request targets the API gateway.
 *
 * The gateway root is either a same-origin path ("/api") or an absolute URL
 * (NEXT_PUBLIC_API_URL). A same-origin path is matched directly; an absolute
 * root is matched by origin and path prefix.
 */
export const isApiRequest = (input: RequestInfo | URL): boolean => {
  const raw = requestUrl(input);
  if (!raw) return false;
  if (raw.startsWith('/api')) return true;

  if (typeof window === 'undefined') return false;

  try {
    const target = new URL(raw, window.location.href);
    const base = new URL(API_BASE, window.location.href);
    return target.origin === base.origin && target.pathname.startsWith(base.pathname);
  } catch {
    return false;
  }
};

const buildHeaders = (base: HeadersInit | undefined, token: string | null): Headers => {
  const headers = new Headers(base);
  // Marks the request as script-initiated. The gateway rejects a
  // cookie-authenticated mutation that arrives without it, because a page on
  // another origin could ride the victim's session.
  if (!headers.has('X-Requested-With')) {
    headers.set('X-Requested-With', 'XMLHttpRequest');
  }
  // The in-memory token shortens the window where a page reload has to wait
  // for a cookie round-trip. After a reload it is absent and the cookie
  // alone authenticates the request.
  if (token && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  return headers;
};

/**
 * `fetch` with one jittered retry for a dropped connection.
 *
 * The jitter matters: every open tab that lost the connection at the same
 * moment would otherwise retry at the same moment.
 */
const safeFetch = async (input: RequestInfo | URL, init: RequestInit): Promise<Response> => {
  try {
    return await rawFetch(input, init);
  } catch {
    await new Promise((r) => setTimeout(r, 150 + Math.floor(Math.random() * 300)));
    try {
      return await rawFetch(input, init);
    } catch {
      return new Response(
        JSON.stringify({ error: 'SERVICE_UNAVAILABLE', message: 'Backend service unreachable' }),
        { status: 503, headers: { 'Content-Type': 'application/json' } }
      );
    }
  }
};

/**
 * Perform a request against the API gateway with the full session contract:
 * the cookie, the bearer token, the CSRF header and a single 401 refresh.
 */
export async function apiFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const url = requestUrl(input);

  // Not an API request — leave it completely alone.
  if (!isApiRequest(input)) {
    return safeFetch(input, init);
  }

  const method = (
    init.method || (typeof Request !== 'undefined' && input instanceof Request ? input.method : 'GET')
  ).toUpperCase();
  const isRefreshCall = url.includes('/users/refresh');

  const send = (token: string | null): Promise<Response> => {
    const headers = buildHeaders(init.headers, token);
    const credentials = init.credentials ?? 'include';

    if (typeof Request !== 'undefined' && input instanceof Request) {
      return safeFetch(new Request(input, { headers, credentials }), {});
    }
    return safeFetch(input, { ...init, headers, credentials });
  };

  let res = await send(getSessionToken());

  if (res.status !== 401 || isRefreshCall) return res;

  authLog('Received 401 for request:', url, 'Attempting token refresh...');
  const refreshed = await refreshSessionToken(API_BASE);
  if (!refreshed) {
    handleAuthenticationFailure('Token refresh failed');
    return res;
  }

  // A request with a body cannot be replayed: the body was already consumed.
  if (!REPLAYABLE_METHODS.has(method)) {
    return res;
  }

  res = await send(getSessionToken());
  if (res.status === 401) {
    handleAuthenticationFailure('Retried request still unauthorized');
  }
  return res;
}

let patched = false;

/**
 * Install the patch. Idempotent — React runs effects twice in development.
 */
export const installFetchPatch = (): void => {
  if (patched || typeof window === 'undefined') return;
  patched = true;
  nativeFetch = window.fetch.bind(window);
  const original = nativeFetch;
  window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    if (!isApiRequest(input)) return original(input, init);
    return apiFetch(input, init);
  }) as typeof window.fetch;
};
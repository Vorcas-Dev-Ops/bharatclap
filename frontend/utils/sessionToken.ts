/**
 * Browser session-token custody.
 *
 * The auth service issues the access token twice: once in the response body
 * (for native clients that cannot use cookies) and once as the httpOnly
 * `access_token` cookie (for browsers). Only the cookie is safe in a browser:
 * script can read localStorage and document.cookie, but it cannot read an
 * httpOnly cookie. A second, script-readable copy of the token therefore
 * turns any XSS (or a compromised third-party bundle) into a full account
 * takeover that survives until the token expires.
 *
 * Rules enforced here:
 *   1. The token is never written to localStorage, sessionStorage or
 *      document.cookie. It lives in a module-scoped variable only, so it
 *      disappears on reload and cannot be scraped from storage.
 *   2. Legacy copies written by earlier builds are purged on login/logout so
 *      an already-compromised session cannot keep a readable token around.
 *   3. "Is somebody logged in?" is answered by a *hint* (session_hint /
 *      userRole), never by the presence of a token. A hint is not a
 *      credential: it only tells the client to ask the server who the user
 *      is. The server decides, from the httpOnly cookie.
 *
 * The module deliberately has no imports so it can be unit tested outside a
 * bundler (node --experimental-strip-types).
 */

export const ACCESS_COOKIE_NAME = 'access_token';

/** Storage keys that earlier builds used to park the access token. */
export const LEGACY_TOKEN_STORAGE_KEYS = ['token', 'jwt', 'adminToken'] as const;

/** Cookie names that earlier builds used to park the access token. */
export const LEGACY_TOKEN_COOKIE_NAMES = ['token', 'access_token', 'jwt'] as const;

/** Paths the legacy cookie copies may have been written under. */
const COOKIE_PATHS = ['/', '/admin', '/provider', '/user'];

let inMemoryToken: string | null = null;

/** The access token of the current page session, or null. Never persisted. */
export const getSessionToken = (): string | null => inMemoryToken;

export const setSessionToken = (token?: string | null): void => {
  inMemoryToken = token ? String(token) : null;
};

export const clearSessionToken = (): void => {
  inMemoryToken = null;
};

/**
 * Authorization header for a request.
 *
 * Empty when there is no in-memory token: the request is then authenticated
 * by the httpOnly cookie alone, which is the normal state after a reload.
 */
export const authHeaders = (): Record<string, string> => {
  const token = getSessionToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
};

const safeLocalStorage = (): Storage | null => {
  try {
    if (typeof window === 'undefined') return null;
    return window.localStorage ?? null;
  } catch {
    // Storage can throw in private mode / sandboxed iframes.
    return null;
  }
};

const safeDocument = (): Document | null => {
  try {
    if (typeof document === 'undefined') return null;
    return document;
  } catch {
    return null;
  }
};

/**
 * Remove every script-readable copy of the access token left behind by an
 * earlier build. Deleting an httpOnly cookie from script is a no-op in the
 * browser (which is exactly what we want: the server owns that cookie).
 */
export const purgeLegacyTokenStorage = (): void => {
  const store = safeLocalStorage();
  if (store) {
    for (const key of LEGACY_TOKEN_STORAGE_KEYS) {
      try {
        store.removeItem(key);
      } catch {
        // ignore: a storage failure must never break logout
      }
    }
  }

  const doc = safeDocument();
  if (doc) {
    for (const name of LEGACY_TOKEN_COOKIE_NAMES) {
      for (const path of COOKIE_PATHS) {
        try {
          doc.cookie = `${name}=; Max-Age=0; path=${path};`;
        } catch {
          // ignore
        }
      }
    }
  }
};

const cookieHas = (doc: Document, name: string, valuePattern?: RegExp): boolean => {
  const jar = doc.cookie || '';
  const entries = jar.split(';').map((part) => part.trim());
  for (const entry of entries) {
    const eq = entry.indexOf('=');
    if (eq === -1) continue;
    if (entry.slice(0, eq) !== name) continue;
    if (!valuePattern) return true;
    if (valuePattern.test(entry.slice(eq + 1))) return true;
  }
  return false;
};

/**
 * True when the browser still looks like it has a session.
 *
 * This is a hint, not proof of authentication: it only decides whether the
 * client should ask the server "who am I?". The server answers from the
 * httpOnly cookie.
 */
export const hasStoredSession = (): boolean => {
  if (inMemoryToken) return true;

  const store = safeLocalStorage();
  if (store) {
    try {
      if (store.getItem('session_hint') === '1') return true;
      if (store.getItem('userRole')) return true;
    } catch {
      // ignore
    }
  }

  const doc = safeDocument();
  if (doc) {
    if (cookieHas(doc, 'session_hint', /^1$/)) return true;
    if (cookieHas(doc, 'userRole', /.+/)) return true;
  }

  return false;
};

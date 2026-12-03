import Cookies from 'js-cookie';
import { disconnectSocket } from '@/services/socket';
import {
  clearSessionToken,
  purgeLegacyTokenStorage,
  setSessionToken,
} from '@/utils/sessionToken';

export { getSessionToken, hasStoredSession, setSessionToken } from '@/utils/sessionToken';

export type AuthStatus = 'AUTH_LOADING' | 'AUTHENTICATED' | 'UNAUTHENTICATED' | 'AUTH_RECONNECTING';

const isBrowser = typeof window !== 'undefined';
let loggingOutInProcess = false;

export const getIsLoggingOut = (): boolean => loggingOutInProcess;

// Development-only auth lifecycle logger
export const authLog = (msg: string, ...args: any[]): void => {
  if (process.env.NODE_ENV !== 'production') {
    console.log(`[Auth] ${msg}`, ...args);
  }
};

// BroadcastChannel for instant cross-tab sync
export const authChannel: BroadcastChannel | null = isBrowser && 'BroadcastChannel' in window
  ? new BroadcastChannel('bharatclap_auth')
  : null;

/**
 * Clear all client-side authentication storage and notify all tabs/listeners
 */
export const clearAuthState = (): void => {
  loggingOutInProcess = true;
  authLog('Clearing client authentication state');

  if (isBrowser) {
    // 1. Sever any active WebSocket connections immediately
    try {
      disconnectSocket();
    } catch {}

    // 2. Drop the in-memory access token and every script-readable copy of it
    //    that an earlier build may have left behind.
    clearSessionToken();
    purgeLegacyTokenStorage();

    // 3. Clear LocalStorage and SessionStorage completely
    localStorage.removeItem('user');
    localStorage.removeItem('userRole');
    localStorage.removeItem('session_hint');
    localStorage.removeItem('authUser');
    localStorage.removeItem('userLocation');
    localStorage.removeItem('userLocationId');
    localStorage.removeItem('userLocationObj');
    sessionStorage.clear();

    // 4. Clear Cookies with explicit root path and subpaths
    Cookies.remove('access_token', { path: '/' });
    Cookies.remove('token', { path: '/' });
    Cookies.remove('userRole', { path: '/' });
    Cookies.remove('session_hint', { path: '/' });
    Cookies.remove('jwt', { path: '/' });

    // Fallback document.cookie cleanup for all path variants
    const paths = ['/', '/admin', '/provider', '/user'];
    paths.forEach((p) => {
      document.cookie = `access_token=; Max-Age=0; path=${p};`;
      document.cookie = `token=; Max-Age=0; path=${p};`;
      document.cookie = `userRole=; Max-Age=0; path=${p};`;
      document.cookie = `session_hint=; Max-Age=0; path=${p};`;
      document.cookie = `jwt=; Max-Age=0; path=${p};`;
    });

    // 5. Notify other tabs via BroadcastChannel & window event
    try {
      authChannel?.postMessage({ type: 'LOGOUT' });
    } catch {}

    window.dispatchEvent(new Event('auth-logout'));
  }
};

/**
 * Remember that a session exists.
 *
 * The access token is NOT stored here. The browser authenticates with the
 * httpOnly `access_token` cookie that the auth service set on the login
 * response; a script-readable copy would be readable by any XSS. The token is
 * kept in memory for the lifetime of the page only, and the session hint below
 * is a non-secret marker that tells the client to ask the server who the user
 * is after a reload.
 */
export const setAuthState = (token?: string | null, role?: string | null): void => {
  loggingOutInProcess = false;
  authLog('Setting client authentication state for role:', role);

  setSessionToken(token ?? null);

  if (isBrowser) {
    const isSecure = window.location.protocol === 'https:';
    const cookieOpts: Cookies.CookieAttributes = {
      expires: 7,
      path: '/',
      sameSite: 'lax',
      secure: isSecure,
    };
    Cookies.set('session_hint', '1', cookieOpts);
    localStorage.setItem('session_hint', '1');
    // Remove the script-readable token copies written by earlier builds so an
    // already-compromised session cannot keep one around.
    purgeLegacyTokenStorage();
    if (role) {
      localStorage.setItem('userRole', role);
      Cookies.set('userRole', role, cookieOpts);
    }

    try {
      authChannel?.postMessage({ type: 'LOGIN' });
    } catch {}

    window.dispatchEvent(new Event('auth-login'));
  }
};

/**
 * Canonical logout helper: completely clears state and replaces window location
 */
export const logoutAndRedirect = (redirectUrl = '/login'): void => {
  clearAuthState();
  if (isBrowser) {
    window.location.replace(redirectUrl);
  }
};

/**
 * Centralized authentication error handler
 */
export const handleAuthenticationFailure = (reason: string, returnUrl?: string): void => {
  authLog('Authentication failure:', reason);
  clearAuthState();
  if (isBrowser) {
    const isCurrentAdmin = window.location.pathname.startsWith('/admin');
    const isCurrentProvider = window.location.pathname.startsWith('/provider');
    const targetLogin = isCurrentAdmin ? '/admin/login' : isCurrentProvider ? '/provider/login' : '/login';
    const dest = returnUrl
      ? `${targetLogin}?relogin=true&returnUrl=${encodeURIComponent(returnUrl)}`
      : `${targetLogin}?relogin=true`;
    if (window.location.pathname !== targetLogin) {
      window.location.replace(dest);
    }
  }
};

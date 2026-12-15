import type { Request, Response, NextFunction } from 'express';
import { readAccessToken, MUTATING_HTTP_METHODS } from '@bharatclap/shared';
import { isAllowedOrigin } from '../utils/corsConfig';

/**
 * Cookie authentication for every proxied API path.
 *
 * The browser keeps its session in the httpOnly `access_token` cookie that the
 * auth service sets on login and refresh. Script cannot read that cookie, so
 * the frontend has no bearer token to attach once the page has been reloaded
 * -- but the downstream services (booking, catalog, payment, ...) only
 * understand `Authorization: Bearer <token>`.
 *
 * This middleware is the bridge: it turns the cookie into the bearer header
 * the services expect. It is deliberately the ONLY place in the request path
 * that reads the cookie, so the rule "the browser authenticates with a cookie,
 * everything else speaks bearer tokens" stays true and reviewable.
 *
 * CSRF
 * ----
 * A cookie is attached by the browser, not by the page, so a cross-site
 * request can ride the victim's session. Two independent defences are in
 * place:
 *
 *   1. The auth service sets the cookie with SameSite=Lax, so a cross-site
 *      POST/PUT/PATCH/DELETE does not carry it at all. The check below is
 *      therefore defence in depth rather than the only barrier.
 *   2. A cookie-authenticated mutating request must either be script
 *      initiated (`X-Requested-With: XMLHttpRequest`, which forces a CORS
 *      preflight that another origin cannot pass) or come from one of this
 *      application's own origins.
 *
 * Requests that already carry an Authorization header are left alone: those
 * are native clients, or a browser page that still holds the in-memory token.
 */
const MUTATING_METHODS = new Set<string>(MUTATING_HTTP_METHODS);

export const gatewayCookieAuth = (req: Request, res: Response, next: NextFunction): void => {
  const reqUrl = req.originalUrl || req.url || '';

  // Only the proxied API surface uses cookie authentication.
  if (!reqUrl.startsWith('/api')) {
    next();
    return;
  }

  // Bearer wins: an explicit Authorization header is never overridden.
  if (req.headers.authorization) {
    next();
    return;
  }

  const token = readAccessToken(req);
  if (!token) {
    next();
    return;
  }

  if (MUTATING_METHODS.has(req.method.toUpperCase())) {
    const isScriptInitiated = req.get('X-Requested-With') === 'XMLHttpRequest';
    const origin = req.get('origin');
    // A browser always sends Origin on a mutating request. A request without
    // one cannot be a browser form post, so it is not a CSRF candidate.
    const isFirstParty = !origin || isAllowedOrigin(origin);

    if (!isScriptInitiated && !isFirstParty) {
      res.status(403).json({
        success: false,
        message: 'Cross-site request rejected: missing CSRF header (X-Requested-With: XMLHttpRequest)',
        errorCode: 'FORBIDDEN_CSRF',
      });
      return;
    }
  }

  // The downstream services authenticate from the Authorization header only.
  req.headers.authorization = `Bearer ${token}`;

  next();
};
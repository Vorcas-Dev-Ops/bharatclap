import type { Request, Response, NextFunction } from 'express';

/**
 * Remove the service-to-service credentials from every request that arrives
 * from OUTSIDE the cluster.
 *
 * `x-internal-service-key` is what a sibling service presents to reach an
 * `internalAuth` route, and `x-authoritative` / `?authoritative` are the bypass
 * flags some internal callers set. None of them may be supplied by a browser or
 * a mobile app: the gateway is the only public entry point, so whatever a client
 * sends has to be dropped BEFORE the request is proxied. If it were forwarded,
 * any caller could present itself as a trusted service and reach every internal
 * route behind the gateway.
 *
 * The headers are DELETED rather than overwritten with an empty value, so a
 * downstream `req.headers['x-internal-service-key']` read sees `undefined` and
 * an `internalAuth` comparison fails closed instead of matching an empty string.
 */
export const stripInternalHeaders = (
  req: Request,
  _res: Response,
  next: NextFunction
): void => {
  if (req.headers['x-internal-service-key']) {
    delete req.headers['x-internal-service-key'];
  }
  if (req.headers['x-authoritative']) {
    delete req.headers['x-authoritative'];
  }
  if (req.query && (req.query as any).authoritative) {
    delete (req.query as any).authoritative;
  }
  next();
};

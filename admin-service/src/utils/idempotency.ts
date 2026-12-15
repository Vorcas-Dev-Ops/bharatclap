import { Request, Response, NextFunction } from 'express';
import { isMutatingHttpMethod } from '@bharatclap/shared';
import { CacheService } from '../cache/cache.service';
import { Logger } from '../logger/logger';

const IN_FLIGHT_TTL_SEC = 60;
// Process-local in-flight set: CacheService has no atomic SETNX, so this
// closes the duplicate window within a single instance (multi-instance
// deployments should front admin-service with sticky routing or a lock).
const localInFlight = new Set<string>();

/**
 * Idempotency guard for admin mutations.
 * - Keys are scoped per admin + method + route so one tenant's key can never
 *   replay another admin's cached response.
 * - A short in-flight marker turns concurrent duplicates into 409 instead of
 *   executing the mutation twice.
 * - Only 2xx responses are cached for replay.
 */
export const idempotencyGuard = (ttlSeconds: number = 86400) => {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const key = req.headers['x-idempotency-key'] as string;
    if (!key || !isMutatingHttpMethod(req.method)) {
      return next(); // Proceed normally if no idempotency key is passed
    }
    if (!/^[A-Za-z0-9._:-]{8,128}$/.test(key)) {
      res.status(400).json({
        success: false,
        message: 'x-idempotency-key must be 8-128 chars of [A-Za-z0-9._:-]',
        errorCode: 'INVALID_IDEMPOTENCY_KEY',
        correlationId: (req as any).correlationId,
        timestamp: new Date().toISOString(),
      });
      return;
    }

    const adminId = (req as any).user?.id || 'anonymous';
    const scope = `${adminId}:${req.method}:${(req as any).baseUrl || req.path.split('?')[0]}`;
    const responseCacheKey = `idempotency:${scope}:${key}`;
    const inFlightKey = `${responseCacheKey}:in-flight`;

    const cachedResponse = await CacheService.get<any>(responseCacheKey);
    if (cachedResponse) {
      Logger.info('[IDEMPOTENCY] Replayed cached response', { key, adminId });
      res.status(200).json(cachedResponse);
      return;
    }

    if (localInFlight.has(inFlightKey) || (await CacheService.get<any>(inFlightKey))) {
      res.status(409).json({
        success: false,
        message: 'A request with this idempotency key is already in progress',
        errorCode: 'IDEMPOTENCY_REQUEST_IN_FLIGHT',
        correlationId: (req as any).correlationId,
        timestamp: new Date().toISOString(),
      });
      return;
    }
    localInFlight.add(inFlightKey);
    await CacheService.set(inFlightKey, { startedAt: Date.now() }, IN_FLIGHT_TTL_SEC);

    // Intercept JSON send to cache original response
    const originalJson = res.json.bind(res);
    let cleanedUp = false;
    const releaseInFlight = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      CacheService.delete(inFlightKey).catch(() => {});
      localInFlight.delete(inFlightKey);
    };
    res.json = (body: any): Response => {
      if (res.statusCode >= 200 && res.statusCode < 300) {
        CacheService.set(responseCacheKey, body, ttlSeconds).catch(() => {});
      }
      releaseInFlight();
      return originalJson(body);
    };
    // Non-json terminations (errors forwarded to the error handler, etc.)
    res.on('finish', releaseInFlight);

    next();
  };
};

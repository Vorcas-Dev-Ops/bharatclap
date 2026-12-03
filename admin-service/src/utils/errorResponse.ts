import { Request, Response } from 'express';
import { Logger } from '../logger/logger';
import { AppConfig } from '../config/app.config';

/**
 * Consistent 5xx response for controllers: full error details are logged
 * server-side only; clients get a safe generic message (dev keeps the real
 * one for debuggability). Never leaks upstream/driver internals in prod.
 */
export function sendInternalServerError(req: Request, res: Response, fallbackMessage: string, err?: any, errorCode = 'INTERNAL_ERROR'): void {
  Logger.error(fallbackMessage, {
    error: err?.message || err,
    url: req.url,
    method: req.method,
    adminId: (req as any).user?.id,
    correlationId: (req as any).correlationId,
  });

  const exposeDetail = AppConfig.NODE_ENV !== 'production' && err?.message;
  res.status(500).json({
    success: false,
    message: exposeDetail ? err.message : fallbackMessage,
    errorCode,
    correlationId: (req as any).correlationId || `corr_${Date.now()}`,
    timestamp: new Date().toISOString(),
  });
}

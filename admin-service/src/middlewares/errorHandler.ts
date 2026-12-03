import { Request, Response, NextFunction } from 'express';
import { Logger } from '../logger/logger';
import { AppConfig } from '../config/app.config';

/**
 * Global error handler.
 * Internal error details (driver messages, upstream URLs, stacks) are only
 * logged server-side. Clients receive err.message only for deliberate 4xx
 * HttpErrors; anything unexpected is sanitized to a generic response so the
 * admin surface never leaks infrastructure details.
 */
export const errorHandler = (err: any, req: Request, res: Response, next: NextFunction): void => {
  const status: number = Number(err?.status || err?.statusCode) || 500;

  Logger.error('ADMIN_SERVICE_ERROR', {
    error: err?.message || err,
    stack: err?.stack,
    url: req.url,
    method: req.method,
    status,
    adminId: (req as any).user?.id,
    correlationId: (req as any).correlationId,
  });

  const isClientError = status >= 400 && status < 500;
  const message = isClientError && err?.message
    ? err.message
    : (AppConfig.NODE_ENV === 'production'
        ? 'Internal Server Error'
        : (err?.message || 'Internal Server Error'));

  res.status(status).json({
    success: false,
    message,
    errorCode: err?.errorCode || (isClientError ? 'REQUEST_ERROR' : 'INTERNAL_ERROR'),
    correlationId: (req as any).correlationId || `corr_${Date.now()}`,
    timestamp: new Date().toISOString(),
    ...(AppConfig.NODE_ENV !== 'production' && err?.details ? { details: err.details } : {}),
  });
};

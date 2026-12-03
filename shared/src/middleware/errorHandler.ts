import { Request, Response, NextFunction } from 'express';
import { AppError } from '../errors';
import { ErrorCodes } from '../constants/errorCodes';
import { sendError } from '../utils/apiResponse';
import { logger } from '../logger';
import { writeLog } from '../utils/logWriter';

/** ponytail: infer log category from the request path — one function, all services */
function inferCategory(path: string): 'system' | 'provider' | 'user' {
  if (/^\/(api\/)?providers?/i.test(path) || /dispatch|wallet|settlement/i.test(path)) return 'provider';
  if (/^\/(api\/)?(users?|bookings?|payments?|address|cart|orders?)/i.test(path)) return 'user';
  return 'system';
}

export const globalErrorHandler = (
  err: any,
  req: Request,
  res: Response,
  _next: NextFunction
): void => {
  // Known custom AppErrors
  if (err instanceof AppError) {
    sendError(res, err.statusCode, err.message, err.errorCode);
    return;
  }

  // Zod Validation Error
  if (err?.name === 'ZodError' || err?.constructor?.name === 'ZodError') {
    const formattedErrors = (err.errors || []).map((e: any) => ({
      field: e.path ? e.path.join('.') : undefined,
      message: e.message
    }));
    sendError(res, 400, 'Validation error', ErrorCodes.VALIDATION_ERROR, formattedErrors);
    return;
  }

  // PostgreSQL unique violation (replaces MongoDB E11000)
  if (err?.code === '23505') {
    const field = err?.constraint || String(err?.detail || '').replace(/^Key \((.*?)\).*$/, '$1') || 'resource';
    sendError(res, 409, `Duplicate entry detected for ${field}`, ErrorCodes.DUPLICATE_REQUEST);
    return;
  }

  // PostgreSQL serialization failure / deadlock detected — safe to retry
  if (err?.code === '40001' || err?.code === '40P01') {
    sendError(res, 409, 'Concurrent update conflict. Please retry.', ErrorCodes.VERSION_CONFLICT);
    return;
  }

  // Log unhandled unexpected errors
  logger.error('Unhandled internal server error', err, {
    action: 'UNHANDLED_ERROR',
    metadata: {
      path: req.originalUrl,
      method: req.method
    }
  });

  // Persist to logs.system_logs (fire-and-forget, PostgreSQL)
  writeLog('error', inferCategory(req.originalUrl), err?.message || 'Unhandled error', {
    error_code: 'UNHANDLED_ERROR',
    stack: err?.stack,
    path: req.originalUrl,
    method: req.method,
  });

  const isProd = process.env.NODE_ENV === 'production';
  sendError(
    res,
    500,
    isProd ? 'Internal server error' : (err?.message || 'Internal server error'),
    ErrorCodes.INTERNAL_ERROR,
    isProd ? undefined : err?.stack
  );
};


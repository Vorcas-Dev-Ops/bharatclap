import { Request, Response, NextFunction } from 'express';

export interface RequestContext {
  requestId: string;
  correlationId: string;
  ip: string;
  userAgent: string;
  requestTime: string;
}

/**
 * Attaches request-scoped metadata only. Identity (admin id/role/permissions)
 * is resolved by authMiddleware from the authoritative auth-service record —
 * this middleware must never fabricate defaults like 'super_admin'.
 */
export const requestContextMiddleware = (req: Request, res: Response, next: NextFunction): void => {
  const now = Date.now();
  const correlationId = ((req.headers['x-correlation-id'] as string) || '').slice(0, 128) || `corr_${now}_${Math.random().toString(36).slice(2, 8)}`;
  const requestId = ((req.headers['x-request-id'] as string) || '').slice(0, 128) || `req_${now}`;

  const context: RequestContext = {
    requestId,
    correlationId,
    ip: req.ip || req.socket.remoteAddress || '127.0.0.1',
    userAgent: (req.headers['user-agent'] as string) || 'unknown',
    requestTime: new Date().toISOString(),
  };

  (req as any).context = context;
  (req as any).correlationId = correlationId;

  res.setHeader('x-correlation-id', correlationId);
  res.setHeader('x-request-id', requestId);

  next();
};

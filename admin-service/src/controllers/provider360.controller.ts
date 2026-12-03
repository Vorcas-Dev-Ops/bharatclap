import { Request, Response } from 'express';
import { Provider360Service } from '../services/provider360.service';
import { AuditLogger } from '../logger/auditLogger';
import { Logger } from '../logger/logger';

export class Provider360Controller {
  static async getProvider360(req: Request, res: Response): Promise<void> {
    const correlationId = (req as any).correlationId || `corr_${Date.now()}`;
    try {
      const id = req.params.id as string;
      const data = await Provider360Service.getProvider360(id, (req as any).accessToken);

      if (!data) {
        res.status(404).json({
          success: false,
          message: 'Provider not found',
          errorCode: 'PROVIDER_NOT_FOUND',
          correlationId,
          timestamp: new Date().toISOString(),
        });
        return;
      }

      AuditLogger.log({
        adminId: (req as any).user?.id || 'unknown',
        action: 'VIEW_PROVIDER_360',
        resource: `Provider:${id}`,
        ip: req.ip || '127.0.0.1',
        browser: req.headers['user-agent'] || 'Browser',
        correlationId
      });

      res.status(200).json({
        success: true,
        message: 'Provider 360 loaded successfully',
        timestamp: new Date().toISOString(),
        correlationId,
        data
      });
    } catch (err: any) {
      Logger.error('Provider 360 load failed', { error: err?.message, correlationId });
      res.status(503).json({
        success: false,
        message: 'Provider 360 data temporarily unavailable',
        errorCode: 'PROVIDER_360_UPSTREAM_ERROR',
        correlationId,
        timestamp: new Date().toISOString(),
      });
    }
  }
}

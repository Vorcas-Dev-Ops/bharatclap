import { Request, Response } from 'express';
import { Customer360Service } from '../services/customer360.service';
import { AuditLogger } from '../logger/auditLogger';
import { Logger } from '../logger/logger';

export class Customer360Controller {
  static async getCustomer360(req: Request, res: Response): Promise<void> {
    const correlationId = (req as any).correlationId || `corr_${Date.now()}`;
    try {
      const id = req.params.id as string;
      const data = await Customer360Service.getCustomer360(id, (req as any).accessToken);

      if (!data) {
        res.status(404).json({
          success: false,
          message: 'Customer not found',
          errorCode: 'CUSTOMER_NOT_FOUND',
          correlationId,
          timestamp: new Date().toISOString(),
        });
        return;
      }

      AuditLogger.log({
        adminId: (req as any).user?.id || 'unknown',
        action: 'VIEW_CUSTOMER_360',
        resource: `Customer:${id}`,
        ip: req.ip || '127.0.0.1',
        browser: req.headers['user-agent'] || 'Browser',
        correlationId
      });

      res.status(200).json({
        success: true,
        message: 'Customer 360 loaded successfully',
        timestamp: new Date().toISOString(),
        correlationId,
        data
      });
    } catch (err: any) {
      Logger.error('Customer 360 load failed', { error: err?.message, correlationId });
      const upstream = err?.response?.status;
      res.status(upstream === 404 ? 404 : 503).json({
        success: false,
        message: upstream === 404 ? 'Customer not found' : 'Customer 360 data temporarily unavailable',
        errorCode: upstream === 404 ? 'CUSTOMER_NOT_FOUND' : 'CUSTOMER_360_UPSTREAM_ERROR',
        correlationId,
        timestamp: new Date().toISOString(),
      });
    }
  }
}

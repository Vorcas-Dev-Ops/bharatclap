import { Request, Response } from 'express';
import { AuditService } from '../services/audit.service';

export class AuditController {
  static async getAuditLogs(req: Request, res: Response): Promise<void> {
    try {
      const page = Math.max(1, Number(req.query.page) || 1);
      const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
      const data = await AuditService.getAuditLogs({
        page,
        limit,
        authorization: (req as any).accessToken ? `Bearer ${(req as any).accessToken}` : undefined,
      });
      res.status(200).json({
        success: true,
        message: 'Audit logs loaded successfully',
        timestamp: new Date().toISOString(),
        correlationId: (req as any).correlationId,
        data
      });
    } catch (err: any) {
      res.status(err?.status || 500).json({
        success: false,
        message: err?.status ? err.message : 'Failed to load audit logs',
        errorCode: err?.errorCode || 'AUDIT_ERROR',
        correlationId: (req as any).correlationId,
        timestamp: new Date().toISOString(),
      });
    }
  }
}

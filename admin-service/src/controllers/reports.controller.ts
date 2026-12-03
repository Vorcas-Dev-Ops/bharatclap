import { Request, Response } from 'express';
import { ReportsService } from '../services/reports.service';

export class ReportsController {
  static async getReports(req: Request, res: Response): Promise<void> {
    try {
      const type = (req.query.type as string) || 'revenue';
      const data = await ReportsService.getReport({ ...req.query, type }, (req as any).accessToken);

      res.status(200).json({
        success: true,
        message: `Report (${type}) loaded successfully`,
        timestamp: new Date().toISOString(),
        correlationId: (req as any).correlationId || `corr_${Date.now()}`,
        data
      });
    } catch (err: any) {
      // Service throws deliberate 502/503 with safe messages — pass through
      const status = err?.status || 500;
      res.status(status).json({
        success: false,
        message: status < 500 || err?.errorCode ? err.message || 'Failed to load report' : 'Failed to load report',
        errorCode: err?.errorCode || 'REPORT_ERROR',
        correlationId: (req as any).correlationId || `corr_${Date.now()}`,
        timestamp: new Date().toISOString(),
      });
    }
  }
}

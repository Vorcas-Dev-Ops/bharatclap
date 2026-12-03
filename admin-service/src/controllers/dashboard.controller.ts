import { Request, Response } from 'express';
import { DashboardService } from '../services/dashboard.service';
import { sendInternalServerError } from '../utils/errorResponse';

export class DashboardController {
  static async getDashboardMetrics(req: Request, res: Response): Promise<void> {
    try {
      const data = await DashboardService.getDashboardMetrics(req.query);
      res.status(200).json({
        success: true,
        message: 'Admin Dashboard metrics loaded successfully',
        timestamp: new Date().toISOString(),
        correlationId: (req as any).correlationId || `corr_${Date.now()}`,
        data
      });
    } catch (err: any) {
      sendInternalServerError(req, res, 'Failed to load Dashboard metrics', err, 'DASHBOARD_ERROR');
    }
  }
}

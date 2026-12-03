import { Request, Response } from 'express';
import { SystemService } from '../services/system.service';
import { sendInternalServerError } from '../utils/errorResponse';

export class SystemController {
  static async getSystemOverview(req: Request, res: Response): Promise<void> {
    try {
      const data = await SystemService.getSystemOverview();
      res.status(200).json({
        success: true,
        message: 'System overview loaded successfully',
        timestamp: new Date().toISOString(),
        correlationId: (req as any).correlationId,
        data
      });
    } catch (err: any) {
      sendInternalServerError(req, res, 'Failed to load system overview', err, 'SYSTEM_ERROR');
    }
  }
}

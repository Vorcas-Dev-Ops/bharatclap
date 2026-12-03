import { Request, Response } from 'express';
import { NocService } from '../services/noc.service';
import { sendInternalServerError } from '../utils/errorResponse';

export class NocController {
  static async getNocTelemetry(req: Request, res: Response): Promise<void> {
    try {
      const data = await NocService.getNocTelemetry();
      res.status(200).json({
        success: true,
        message: 'NOC telemetry loaded successfully',
        timestamp: new Date().toISOString(),
        correlationId: (req as any).correlationId || `corr_${Date.now()}`,
        data
      });
    } catch (err: any) {
      sendInternalServerError(req, res, 'Failed to load NOC telemetry', err, 'NOC_ERROR');
    }
  }
}

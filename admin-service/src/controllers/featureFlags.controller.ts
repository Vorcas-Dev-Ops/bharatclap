import { Request, Response } from 'express';
import { FeatureFlagsService } from '../services/featureFlags.service';
import { AuditLogger } from '../logger/auditLogger';
import { sendInternalServerError } from '../utils/errorResponse';

export class FeatureFlagsController {
  static async getFlags(req: Request, res: Response): Promise<void> {
    try {
      const data = await FeatureFlagsService.getFeatureFlags();
      res.status(200).json({
        success: true,
        message: 'Feature flags loaded successfully',
        timestamp: new Date().toISOString(),
        correlationId: (req as any).correlationId,
        data
      });
    } catch (err: any) {
      sendInternalServerError(req, res, 'Failed to load feature flags', err, 'FEATURE_FLAGS_ERROR');
    }
  }

  static async toggleFlag(req: Request, res: Response): Promise<void> {
    const correlationId = (req as any).correlationId || `corr_${Date.now()}`;
    try {
      const key = req.params.key as string;
      const { enabled } = req.body || {};

      const result = await FeatureFlagsService.toggleFeatureFlag(key, enabled);

      if (!result.ok) {
        res.status(result.status).json({
          success: false,
          message: result.error,
          errorCode: result.status === 404 ? 'FEATURE_FLAG_NOT_FOUND' : 'VALIDATION_ERROR',
          correlationId,
          timestamp: new Date().toISOString(),
        });
        return;
      }

      AuditLogger.log({
        adminId: (req as any).user?.id || 'unknown',
        adminName: (req as any).user?.name,
        action: 'TOGGLE_FEATURE_FLAG',
        resource: `FeatureFlag:${key}`,
        newValue: { enabled },
        ip: req.ip || '127.0.0.1',
        browser: (req.headers['user-agent'] as string) || 'Browser',
        correlationId
      });

      res.status(200).json({
        success: true,
        message: `Feature flag [${key}] updated to ${enabled}`,
        timestamp: new Date().toISOString(),
        correlationId,
        data: result.data
      });
    } catch (err: any) {
      sendInternalServerError(req, res, 'Failed to toggle feature flag', err, 'FEATURE_FLAG_TOGGLE_ERROR');
    }
  }
}

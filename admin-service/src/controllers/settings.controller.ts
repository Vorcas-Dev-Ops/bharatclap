import { Request, Response } from 'express';
import { SettingsService, EDITABLE_SETTINGS_FIELDS } from '../services/settings.service';
import { AuditLogger } from '../logger/auditLogger';
import { sendInternalServerError } from '../utils/errorResponse';
import { redactSecrets } from '../utils/pii';

export class SettingsController {
  static async getSettings(req: Request, res: Response): Promise<void> {
    try {
      const data = await SettingsService.getPlatformSettings();
      res.status(200).json({
        success: true,
        message: 'Platform settings loaded successfully',
        timestamp: new Date().toISOString(),
        correlationId: (req as any).correlationId,
        data: { ...data, editableFields: EDITABLE_SETTINGS_FIELDS },
      });
    } catch (err: any) {
      sendInternalServerError(req, res, 'Failed to load settings', err, 'SETTINGS_ERROR');
    }
  }

  static async getPublicSettings(req: Request, res: Response): Promise<void> {
    try {
      const data = await SettingsService.getPublicSettings();
      res.status(200).json({
        success: true,
        message: 'Public platform settings loaded successfully',
        timestamp: new Date().toISOString(),
        correlationId: (req as any).correlationId,
        data
      });
    } catch (err: any) {
      sendInternalServerError(req, res, 'Failed to load public settings', err, 'PUBLIC_SETTINGS_ERROR');
    }
  }

  static async updateSettings(req: Request, res: Response): Promise<void> {
    const correlationId = (req as any).correlationId || `corr_${Date.now()}`;
    try {
      const result = await SettingsService.updatePlatformSettings(req.body, (req as any).accessToken);

      if (!result.ok) {
        res.status(result.status).json({
          success: false,
          message: result.validationErrors?.join('; ') || 'Invalid settings payload',
          errorCode: result.status === 503 ? 'SETTINGS_PERSIST_UNAVAILABLE' : 'VALIDATION_ERROR',
          rejectedFields: result.rejected,
          correlationId,
          timestamp: new Date().toISOString(),
        });
        return;
      }

      const changedKeys = Object.keys(req.body || {}).filter((k) => (EDITABLE_SETTINGS_FIELDS as readonly string[]).includes(k));
      AuditLogger.log({
        adminId: (req as any).user?.id || 'unknown',
        adminName: (req as any).user?.name,
        action: 'UPDATE_SETTINGS',
        resource: 'PlatformSettings',
        newValue: redactSecrets(changedKeys.reduce((acc: Record<string, any>, k) => ({ ...acc, [k]: (req.body as any)[k] }), {})),
        ip: req.ip || '127.0.0.1',
        browser: (req.headers['user-agent'] as string) || 'Browser',
        correlationId
      });

      res.status(200).json({
        success: true,
        message: 'Platform settings updated successfully',
        timestamp: new Date().toISOString(),
        correlationId,
        data: { ...result.data, editableFields: EDITABLE_SETTINGS_FIELDS },
      });
    } catch (err: any) {
      sendInternalServerError(req, res, 'Failed to update settings', err, 'SETTINGS_UPDATE_ERROR');
    }
  }
}

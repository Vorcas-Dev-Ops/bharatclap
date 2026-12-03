import { Logger } from './logger';
import { AuthClient } from '../clients/auth.client';

export interface AuditRecord {
  adminId: string;
  adminName?: string;
  action: string;
  resource: string;
  oldValue?: any;
  newValue?: any;
  ip: string;
  browser: string;
  correlationId: string;
}

export class AuditLogger {
  /**
   * Local structured log + durable write to auth.admin_activity_logs via the
   * auth-service internal endpoint. Persistence is best-effort (the control
   * plane must not fail because the audit hop did), retried once.
   */
  static log(record: AuditRecord) {
    Logger.info('ADMIN_AUDIT_EVENT', {
      ...record,
      timestamp: new Date().toISOString(),
    });
    AuditLogger.persist(record).catch(() => {});
  }

  private static async persist(record: AuditRecord): Promise<void> {
    const entry = {
      admin_id: record.adminId,
      admin_name: record.adminName || 'System',
      action: record.action,
      target_id: record.resource,
      details: {
        old_value: record.oldValue,
        new_value: record.newValue,
        correlation_id: record.correlationId,
      },
      ip_address: record.ip,
      user_agent: record.browser,
    };
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        await AuthClient.createAdminActivityLog(entry);
        return;
      } catch (err: any) {
        if (attempt === 2) {
          Logger.warn('ADMIN_AUDIT_PERSIST_FAILED', {
            error: err?.message,
            action: record.action,
            adminId: record.adminId,
          });
        }
      }
    }
  }
}

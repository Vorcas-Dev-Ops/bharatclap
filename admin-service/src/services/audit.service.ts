import { AuthClient } from '../clients/auth.client';
import { Logger } from '../logger/logger';

/**
 * Reads the durable audit trail (auth.admin_activity_logs) through
 * auth-service — no fabricated history.
 */
export class AuditService {
  static async getAuditLogs(options: { page?: number; limit?: number; authorization?: string } = {}) {
    try {
      const res = await AuthClient.getAdminActivityLogs({
        page: options.page,
        limit: options.limit,
        authorization: options.authorization,
      });
      const rows = Array.isArray(res?.data) ? res.data : [];
      return {
        logs: rows.map((row: any) => ({
          id: row.id,
          admin: row.admin_name || row.admin_id || 'System',
          action: row.action,
          resource: row.target_id || '-',
          ip: row.ip_address || '-',
          browser: row.user_agent || '-',
          details: row.details || undefined,
          timestamp: row.created_at || row.timestamp || null,
        })),
        total: res?.total ?? rows.length,
        page: res?.page ?? (options.page || 1),
        limit: res?.limit ?? (options.limit || 50),
      };
    } catch (err: any) {
      // Fail closed on reads: the dashboard must never present fabricated history
      Logger.warn('AUDIT_READ_FAILED', { error: err?.message });
      throw Object.assign(new Error('Audit trail temporarily unavailable'), { status: 503, errorCode: 'AUDIT_UNAVAILABLE' });
    }
  }
}

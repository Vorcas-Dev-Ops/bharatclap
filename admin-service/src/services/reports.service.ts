import { BookingClient } from '../clients/booking.client';
import { Logger } from '../logger/logger';

/**
 * Reports are computed live by booking-service over real SQL aggregates.
 * If upstream is unavailable we surface a 503 rather than fabricating rows.
 */
export class ReportsService {
  static async getReport(query: Record<string, any>, authorization?: string) {
    try {
      const data = await BookingClient.getReports(query, authorization);
      if (!data) {
        throw Object.assign(new Error('Reports unavailable'), { status: 503, errorCode: 'REPORTS_UNAVAILABLE' });
      }
      return data;
    } catch (err: any) {
      Logger.warn('REPORTS_FETCH_FAILED', { error: err?.message });
      if (err?.status) throw err;
      if (err?.response?.status === 401 || err?.response?.status === 403) {
        throw Object.assign(new Error('Upstream rejected admin credentials for reports'), { status: 502, errorCode: 'REPORTS_UPSTREAM_AUTH' });
      }
      throw Object.assign(new Error('Reports temporarily unavailable'), { status: 503, errorCode: 'REPORTS_UNAVAILABLE' });
    }
  }
}

import axios from 'axios';
import { ENV } from '../config/env';

const baseHeaders = { 'x-internal-service-key': ENV.INTERNAL_SERVICE_KEY };

const authHeaders = (authorization?: string) =>
  authorization ? { ...baseHeaders, Authorization: authorization } : baseHeaders;

export class RefundClient {
  /** protect+admin route — needs the admin bearer token */
  static async getRefundStats(authorization?: string) {
    if (!authorization) return null;
    try {
      const res = await axios.get(`${ENV.REFUND_SERVICE_URL}/api/refunds/stats`, { headers: authHeaders(authorization), timeout: 5000 });
      return res.data?.data || res.data || null;
    } catch (err) {
      return null;
    }
  }

  /** protect+admin route — needs the admin bearer token */
  static async getPendingRefunds(authorization?: string) {
    if (!authorization) return [];
    try {
      const res = await axios.get(`${ENV.REFUND_SERVICE_URL}/api/refunds/pending`, { headers: authHeaders(authorization), timeout: 5000 });
      return res.data?.data || [];
    } catch (err) {
      return [];
    }
  }

  /**
   * Finance & Revenue refund read surface (Phase 1). Date-scoped completed/
   * pending refund totals on the completion basis. Forwards the admin bearer;
   * 401/403 abort the report, other errors degrade just this source to null.
   */
  static async getFinanceRefundSummary(params: { from?: string; to?: string; tz?: string }, authorization?: string) {
    const qs = new URLSearchParams(
      Object.entries(params).filter(([, v]) => v != null).reduce((a: any, [k, v]) => ({ ...a, [k]: String(v) }), {})
    ).toString();
    try {
      const res = await axios.get(`${ENV.REFUND_SERVICE_URL}/api/refunds/admin/finance-summary${qs ? `?${qs}` : ''}`, { headers: authHeaders(authorization), timeout: 8000 });
      return res.data?.data ?? null;
    } catch (err: any) {
      if (err?.response?.status === 401 || err?.response?.status === 403) throw err;
      return null;
    }
  }

  /**
   * Per-booking refund state (batch) — merged by the BFF onto booking rows.
   * null ⇒ refund state unavailable (never silently "no refund").
   */
  static async getFinanceRefundState(bookingIds: string[], authorization?: string) {
    if (!bookingIds.length) return { byBookingId: {} };
    try {
      const res = await axios.get(`${ENV.REFUND_SERVICE_URL}/api/refunds/admin/finance-refund-state?ids=${encodeURIComponent(bookingIds.join(','))}`, { headers: authHeaders(authorization), timeout: 8000 });
      return res.data?.data ?? null;
    } catch (err: any) {
      if (err?.response?.status === 401 || err?.response?.status === 403) throw err;
      return null;
    }
  }
}

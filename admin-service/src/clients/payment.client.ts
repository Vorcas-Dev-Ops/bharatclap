import axios from 'axios';
import { ENV } from '../config/env';

const baseHeaders = { 'x-internal-service-key': ENV.INTERNAL_SERVICE_KEY };

// Routes gated behind protect+admin require the admin's bearer token
const authHeaders = (authorization?: string) =>
  authorization ? { ...baseHeaders, Authorization: authorization } : baseHeaders;

export class PaymentClient {
  static async getVerifiedRevenueMetrics(authorization?: string) {
    try {
      const res = await axios.get(`${ENV.PAYMENT_SERVICE_URL}/api/payments/admin/revenue-metrics`, { headers: authHeaders(authorization), timeout: 6000 });
      return res.data || null;
    } catch (err: any) {
      if (err?.response?.status === 401 || err?.response?.status === 403) throw err;
      return null;
    }
  }

  static async getAdminCollectionMetrics(authorization?: string) {
    try {
      const res = await axios.get(`${ENV.PAYMENT_SERVICE_URL}/api/payments/admin/dashboard-metrics`, { headers: authHeaders(authorization), timeout: 6000 });
      return res.data?.data || res.data || null;
    } catch (err: any) {
      if (err?.response?.status === 401 || err?.response?.status === 403) throw err;
      return null;
    }
  }

  static async getCodOverview(authorization?: string) {
    try {
      const res = await axios.get(`${ENV.PAYMENT_SERVICE_URL}/api/payments/cod/overview`, { headers: authHeaders(authorization), timeout: 6000 });
      return res.data?.data || res.data || null;
    } catch (err: any) {
      if (err?.response?.status === 401 || err?.response?.status === 403) throw err;
      return null;
    }
  }

  /**
   * Finance & Revenue captured collections + gateway-fee read surface (Phase 1).
   * Date-scoped; forwards the admin bearer; 401/403 aborts, other errors degrade
   * just this source to null so it surfaces as an unavailable metric, never 0.
   */
  static async getFinanceCollections(params: { from?: string; to?: string; tz?: string }, authorization?: string) {
    const qs = new URLSearchParams(
      Object.entries(params).filter(([, v]) => v != null).reduce((a: any, [k, v]) => ({ ...a, [k]: String(v) }), {})
    ).toString();
    try {
      const res = await axios.get(`${ENV.PAYMENT_SERVICE_URL}/api/payments/admin/finance-collections${qs ? `?${qs}` : ''}`, { headers: authHeaders(authorization), timeout: 8000 });
      return res.data?.data ?? null;
    } catch (err: any) {
      if (err?.response?.status === 401 || err?.response?.status === 403) throw err;
      return null;
    }
  }

  /**
   * Per-booking capture state (batch) — merged by the BFF onto booking rows.
   * Returns null when the service is unreachable; the caller then leaves the
   * capture column blank (unavailable) rather than asserting "not captured".
   */
  static async getFinanceCaptureState(bookingIds: string[], authorization?: string) {
    if (!bookingIds.length) return { byBookingId: {} };
    try {
      const res = await axios.get(`${ENV.PAYMENT_SERVICE_URL}/api/payments/admin/finance-capture-state?ids=${encodeURIComponent(bookingIds.join(','))}`, { headers: authHeaders(authorization), timeout: 8000 });
      return res.data?.data ?? null;
    } catch (err: any) {
      if (err?.response?.status === 401 || err?.response?.status === 403) throw err;
      return null;
    }
  }
}

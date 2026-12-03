import axios from 'axios';
import { ENV } from '../config/env';

const baseHeaders = { 'x-internal-service-key': ENV.INTERNAL_SERVICE_KEY };

// Routes gated behind protect+admin require the admin's bearer token
const authHeaders = (authorization?: string) =>
  authorization ? { ...baseHeaders, Authorization: authorization } : baseHeaders;

export class BookingClient {
  /** protect+admin route — needs the admin bearer token */
  static async getBookingsByUser(userId: string, authorization?: string) {
    if (!authorization) return [];
    try {
      const res = await axios.get(`${ENV.BOOKING_SERVICE_URL}/api/bookings/user/${userId}`, { headers: authHeaders(authorization), timeout: 5000 });
      return res.data?.data || res.data || [];
    } catch (err) {
      return [];
    }
  }

  /** protect+admin route — needs the admin bearer token */
  static async getBookingsByProvider(providerId: string, authorization?: string) {
    if (!authorization) return [];
    try {
      const res = await axios.get(`${ENV.BOOKING_SERVICE_URL}/api/bookings/provider/${providerId}`, { headers: authHeaders(authorization), timeout: 5000 });
      return res.data?.data || res.data || [];
    } catch (err) {
      return [];
    }
  }

  /** public route */
  static async getReviewsByProvider(providerId: string) {
    try {
      const res = await axios.get(`${ENV.BOOKING_SERVICE_URL}/api/reviews/provider/${providerId}`, { headers: baseHeaders, timeout: 5000 });
      return res.data?.data || [];
    } catch (err) {
      return [];
    }
  }

  /** protect+admin route — needs the admin bearer token */
  static async getComplaintsByUser(userId: string, authorization?: string) {
    if (!authorization) return [];
    try {
      const res = await axios.get(`${ENV.BOOKING_SERVICE_URL}/api/complaints/user/${userId}`, { headers: authHeaders(authorization), timeout: 5000 });
      return res.data?.data || [];
    } catch (err) {
      return [];
    }
  }

  /** protect+admin route — needs the admin bearer token */
  static async getReports(query: Record<string, any>, authorization?: string) {
    const queryStr = new URLSearchParams(
      Object.entries(query).filter(([, v]) => v != null).reduce((acc: any, [k, v]) => ({ ...acc, [k]: String(v) }), {})
    ).toString();
    const res = await axios.get(`${ENV.BOOKING_SERVICE_URL}/api/admin/reports${queryStr ? `?${queryStr}` : ''}`, {
      headers: authHeaders(authorization),
      timeout: 10000,
    });
    return res.data?.data || res.data || null;
  }

  // ── Finance & Revenue read surfaces (Phase 1) ──────────────────────────────
  // Forward the admin's own bearer so booking-service re-derives the granular
  // `finance:*` permission from the LIVE record (Correction C). A 401/403 is
  // propagated, NEVER swallowed into an empty/zero report (acceptance gate 9).
  private static financeQs(params: Record<string, any>): string {
    const qs = new URLSearchParams(
      Object.entries(params).filter(([, v]) => v != null).reduce((a: any, [k, v]) => ({ ...a, [k]: String(v) }), {})
    ).toString();
    return qs ? `?${qs}` : '';
  }

  // 401/403 must abort the report (never silently return empty); any other
  // error degrades that single source to `null` so the BFF can mark exactly
  // that metric unavailable while still serving the rest (gate 8 / gate 9).
  private static async financeGet(url: string, authorization?: string) {
    try {
      const res = await axios.get(url, { headers: authHeaders(authorization), timeout: 10000 });
      return res.data?.data ?? null;
    } catch (err: any) {
      if (err?.response?.status === 401 || err?.response?.status === 403) throw err;
      return null;
    }
  }

  static async getFinanceRevenueComponents(params: { from?: string; to?: string; tz?: string }, authorization?: string) {
    return this.financeGet(`${ENV.BOOKING_SERVICE_URL}/api/bookings/admin/finance/revenue-components${this.financeQs(params)}`, authorization);
  }

  static async getFinanceByCategory(params: { from?: string; to?: string; tz?: string }, authorization?: string) {
    return this.financeGet(`${ENV.BOOKING_SERVICE_URL}/api/bookings/admin/finance/by-category${this.financeQs(params)}`, authorization);
  }

  static async getFinanceTransactions(params: { from?: string; to?: string; tz?: string; page?: number; limit?: number }, authorization?: string) {
    return this.financeGet(`${ENV.BOOKING_SERVICE_URL}/api/bookings/admin/finance/transactions${this.financeQs(params)}`, authorization);
  }
}

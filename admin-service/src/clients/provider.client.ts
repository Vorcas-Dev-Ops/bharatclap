import axios from 'axios';
import { ENV } from '../config/env';

const baseHeaders = { 'x-internal-service-key': ENV.INTERNAL_SERVICE_KEY };

// Routes gated behind protect+admin require the admin's bearer token
const authHeaders = (authorization?: string) =>
  authorization ? { ...baseHeaders, Authorization: authorization } : baseHeaders;

export class ProviderClient {
  /** internalAuth batch route */
  static async getProviderProfile(providerId: string) {
    try {
      const res = await axios.post(`${ENV.PROVIDER_SERVICE_URL}/api/providers/batch`, { ids: [providerId] }, { headers: baseHeaders, timeout: 5000 });
      const rows = res.data?.data || res.data || [];
      return Array.isArray(rows) ? rows[0] || null : null;
    } catch (err) {
      return null;
    }
  }

  /** protect+admin wallet reconciliation route — needs the admin bearer token */
  static async getProviderWallet(providerId: string, authorization?: string) {
    if (!authorization) return null;
    try {
      const res = await axios.get(`${ENV.PROVIDER_SERVICE_URL}/api/wallets/admin/providers/${providerId}/historical-balance`, {
        headers: authHeaders(authorization),
        timeout: 5000,
      });
      return res.data?.data || res.data || null;
    } catch (err) {
      return null;
    }
  }

  /** protect+admin payouts list — needs the admin bearer token */
  static async getProviderPayouts(providerId: string, authorization?: string) {
    if (!authorization) return [];
    try {
      const res = await axios.get(`${ENV.PROVIDER_SERVICE_URL}/api/payouts?provider_id=${providerId}`, {
        headers: authHeaders(authorization),
        timeout: 5000,
      });
      const rows = res.data?.data || res.data || [];
      return Array.isArray(rows) ? rows.filter((p: any) => String(p.provider_id) === String(providerId)) : [];
    } catch (err) {
      return [];
    }
  }

  /** internalAuth search route */
  static async searchProviders(keyword: string) {
    try {
      const res = await axios.post(`${ENV.PROVIDER_SERVICE_URL}/api/providers/internal/search`, { keyword }, { headers: baseHeaders, timeout: 5000 });
      return res.data?.data || res.data || [];
    } catch (err) {
      return [];
    }
  }

  /** internalAuth stats route */
  static async getProviderStats() {
    try {
      const res = await axios.get(`${ENV.PROVIDER_SERVICE_URL}/api/providers/stats`, { headers: baseHeaders, timeout: 5000 });
      return res.data?.data || res.data || null;
    } catch (err) {
      return null;
    }
  }

  /**
   * Finance & Revenue provider earnings read surface. Forwards the admin's own
   * bearer so provider-service re-derives the granular finance permission from
   * the live record; 401/403 abort the report (never degraded to empty).
   */
  static async getEarningsSummary(params: { from?: string; to?: string; tz?: string }, authorization?: string) {
    const qs = new URLSearchParams(
      Object.entries(params).filter(([, v]) => v != null).reduce((a: any, [k, v]) => ({ ...a, [k]: String(v) }), {})
    ).toString();
    try {
      const res = await axios.get(`${ENV.PROVIDER_SERVICE_URL}/api/providers/admin/earnings-summary${qs ? `?${qs}` : ''}`, {
        headers: authHeaders(authorization),
        timeout: 10000,
      });
      return res.data?.data ?? null;
    } catch (err: any) {
      if (err?.response?.status === 401 || err?.response?.status === 403) throw err;
      return null;
    }
  }
}

import axios from 'axios';
import { ENV } from '../config/env';

const headers = { 'x-internal-service-key': ENV.INTERNAL_SERVICE_KEY };

export class AuthClient {
  /**
   * Authoritative internal profile lookup (admin authZ/revocation).
   * Throws on any failure so callers can fail CLOSED — an unreachable
   * auth-service must never default to "allow".
   */
  static async getUserInternal(userId: string): Promise<any> {
    const res = await axios.get(`${ENV.AUTH_SERVICE_URL}/api/users/internal/${userId}`, { headers, timeout: 4000 });
    return res.data || null;
  }

  static async getCustomerProfile(userId: string) {
    try {
      const res = await axios.get(`${ENV.AUTH_SERVICE_URL}/api/users/${userId}`, { headers, timeout: 4000 });
      return res.data?.data || res.data;
    } catch (err) {
      return null;
    }
  }

  /** Durable admin audit trail (auth.admin_activity_logs via auth-service) */
  static async createAdminActivityLog(entry: {
    admin_id: string;
    admin_name?: string;
    action: string;
    target_id?: string;
    details?: any;
    ip_address?: string;
    user_agent?: string;
  }): Promise<void> {
    await axios.post(`${ENV.AUTH_SERVICE_URL}/api/users/internal/admin-activity-log`, entry, { headers, timeout: 4000 });
  }

  static async getAdminActivityLogs(params: { page?: number; limit?: number; authorization?: string } = {}) {
    const query = new URLSearchParams();
    if (params.page) query.set('page', String(params.page));
    if (params.limit) query.set('limit', String(params.limit));
    const res = await axios.get(`${ENV.AUTH_SERVICE_URL}/api/users/admin-activity-logs?${query.toString()}`, {
      headers: {
        ...headers,
        // auth-service gates this read route behind user protect/admin — forward the admin bearer token
        ...(params.authorization ? { Authorization: params.authorization } : {}),
      },
      timeout: 5000,
    });
    return res.data;
  }

  static async searchUsers(keyword: string) {
    const res = await axios.post(`${ENV.AUTH_SERVICE_URL}/api/users/internal/search`, { keyword }, { headers, timeout: 5000 });
    return res.data || [];
  }

  static async getCustomerAddresses(userId: string) {
    try {
      const res = await axios.get(`${ENV.AUTH_SERVICE_URL}/api/address/user/${userId}`, { headers, timeout: 4000 });
      return res.data?.data || [];
    } catch (err) {
      return [];
    }
  }

  static async getAllUsers() {
    try {
      const res = await axios.get(`${ENV.AUTH_SERVICE_URL}/api/users`, { headers, timeout: 4000 });
      return res.data?.data || [];
    } catch (err) {
      return [];
    }
  }
}

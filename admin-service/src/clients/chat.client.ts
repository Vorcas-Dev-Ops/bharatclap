import axios from 'axios';
import { ENV } from '../config/env';

const baseHeaders = { 'x-internal-service-key': ENV.INTERNAL_SERVICE_KEY };

// Booking-service admin chat routes are gated behind protect+admin —
// the admin's bearer token must be forwarded, otherwise every call
// silently fails open to empty data.
const authHeaders = (authorization?: string) =>
  authorization ? { ...baseHeaders, Authorization: authorization } : baseHeaders;

export class ChatClient {
  static async getAdminConversations(query: any, authorization?: string) {
    try {
      const queryString = new URLSearchParams(query as any).toString();
      const res = await axios.get(`${ENV.BOOKING_SERVICE_URL}/api/admin/chat/conversations?${queryString}`, {
        headers: authHeaders(authorization),
        timeout: 5000,
      });
      return res.data?.data || { conversations: [], total: 0 };
    } catch (err: any) {
      console.warn('[CHAT CLIENT WARN] getAdminConversations error:', err?.message || err);
      return { conversations: [], total: 0 };
    }
  }

  static async getAdminChatStats(authorization?: string) {
    try {
      const res = await axios.get(`${ENV.BOOKING_SERVICE_URL}/api/admin/chat/stats`, {
        headers: authHeaders(authorization),
        timeout: 5000,
      });
      return res.data?.data || {
        activeThreadsCount: 0,
        flaggedCount: 0,
        resolvedCount: 0,
        totalCount: 0,
        slaStatus: 'PASS',
      };
    } catch (err: any) {
      console.warn('[CHAT CLIENT WARN] getAdminChatStats error:', err?.message || err);
      return {
        activeThreadsCount: 0,
        flaggedCount: 0,
        resolvedCount: 0,
        totalCount: 0,
        slaStatus: 'PASS',
      };
    }
  }

  static async adminIntervene(conversationId: string, message: string, adminName: string, authorization?: string) {
    const res = await axios.post(
      `${ENV.BOOKING_SERVICE_URL}/api/admin/chat/${conversationId}/intervene`,
      { message, adminName },
      { headers: authHeaders(authorization), timeout: 5000 }
    );
    return res.data?.data;
  }

  static async adminModerate(conversationId: string, action: string, options: { note?: string; messageId?: string; authorization?: string } = {}) {
    const res = await axios.post(
      `${ENV.BOOKING_SERVICE_URL}/api/admin/chat/${conversationId}/moderate`,
      { action, note: options.note, messageId: options.messageId },
      { headers: authHeaders(options.authorization), timeout: 5000 }
    );
    return res.data?.data;
  }
}

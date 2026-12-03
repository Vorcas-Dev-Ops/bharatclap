import { ChatClient } from '../clients/chat.client';
import { CacheService } from '../cache/cache.service';
import { CacheKeys } from '../cache/cacheKeys';
import { CacheTTL } from '../cache/cacheTTL';

export class ChatService {
  static async getChatDashboard(authorization?: string) {
    const cacheKey = CacheKeys.chatDashboard();
    const cached = await CacheService.get(cacheKey);
    if (cached) return cached;

    const stats = await ChatClient.getAdminChatStats(authorization);
    await CacheService.set(cacheKey, stats, CacheTTL.CHAT_DASHBOARD);
    return stats;
  }

  static async getAdminConversations(query: any, authorization?: string) {
    return ChatClient.getAdminConversations(query, authorization);
  }

  /** adminName is always resolved server-side from the authenticated admin */
  static async interveneInConversation(conversationId: string, message: string, adminName: string, authorization?: string) {
    return ChatClient.adminIntervene(conversationId, message, adminName, authorization);
  }

  static async moderateConversation(conversationId: string, action: string, options: { note?: string; messageId?: string; authorization?: string } = {}) {
    return ChatClient.adminModerate(conversationId, action, options);
  }
}

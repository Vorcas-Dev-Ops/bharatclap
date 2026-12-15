import express from 'express';
import {
  getConversations,
  getConversationMessages,
  sendMessage,
  markConversationRead,
  getAdminConversations,
  getAdminChatStats,
  adminIntervene,
  adminModerate,
} from '../controllers/chatController';
import { protect, admin, checkPermission } from '../middleware/authMiddleware';

const router = express.Router();

// User & Provider Chat Endpoints
router.get('/conversations', protect, getConversations);
router.get('/conversations/:conversationId/messages', protect, getConversationMessages);
router.post('/conversations/:conversationId/messages', protect, sendMessage);
router.put('/conversations/:conversationId/read', protect, markConversationRead);

// Admin Chat & Moderation Endpoints.
//
// The admin BFF already gates these with the PascalCase CHAT_VIEW /
// CHAT_INTERVENE / CHAT_MODERATE keys, but the BFF is NOT the only path: the
// gateway proxies /api/chat straight to this service, so a bare `admin` guard
// let any admin sub-role (finance_admin included) read the conversation list
// and intervene in a live chat by calling the service directly, bypassing the
// control plane. The dotted cells below mirror the BFF ceiling exactly:
//   chat:view      -> operations_admin, support_admin
//   chat:intervene -> operations_admin only
//   chat:moderate  -> super_admin only
router.get('/admin/conversations', protect, admin, checkPermission('chat', 'view'), getAdminConversations);
router.get('/admin/stats', protect, admin, checkPermission('chat', 'view'), getAdminChatStats);
router.post('/admin/:conversationId/intervene', protect, admin, checkPermission('chat', 'intervene'), adminIntervene);
router.post('/admin/:conversationId/moderate', protect, admin, checkPermission('chat', 'moderate'), adminModerate);

export default router;

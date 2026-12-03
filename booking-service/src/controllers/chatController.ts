import { Request, Response, NextFunction } from 'express';
import { ChatRepository } from '../repositories/chatRepository';
import { BookingRepository } from '../repositories/bookingRepository';
import { sendSuccess, sendError, ErrorCodes } from '@bharatclap/shared';
import axios from 'axios';
import { getDb } from '../config/db';

const PROVIDER_SERVICE_URL = process.env.PROVIDER_SERVICE_URL || 'http://127.0.0.1:5003';
const INTERNAL_KEY = process.env.INTERNAL_SERVICE_KEY || '';

const scanContentForModeration = (text: string) => {
  if (!text) return { isFlagged: false, riskScore: 0, reasons: [] as string[] };

  const phoneRegex = /(\+?\d{1,4}[-.\s]?)?(\(?\d{3}\)?[-.\s]?)?\d{3}[-.\s]?\d{4}/g;
  const paymentKeywords = ['gpay', 'paytm', 'phonepe', 'cash transfer', 'bank transfer', 'crypto', 'discount outside', 'direct pay'];

  let isFlagged = false;
  const reasons: string[] = [];

  if (phoneRegex.test(text)) {
    isFlagged = true;
    reasons.push('Phone Number Sharing Restriction');
  }

  const lower = text.toLowerCase();
  paymentKeywords.forEach((kw) => {
    if (lower.includes(kw)) {
      isFlagged = true;
      reasons.push(`External Payment Attempt (${kw})`);
    }
  });

  return { isFlagged, riskScore: isFlagged ? 85 : 5, reasons };
};

const emitSocketEvent = async (userId: string, event: string, data: any) => {
  try {
    await axios.post(
      `${PROVIDER_SERVICE_URL}/api/internal/emit`,
      { userId, event, data },
      { headers: { 'x-internal-service-key': INTERNAL_KEY }, timeout: 3000 }
    );
  } catch (err: any) {
    console.warn('[CHAT SOCKET EMIT WARN]', err?.message || err);
  }
};

const MAX_MESSAGE_LENGTH = 4000;

// A role string alone is not scope: only an admin holding an assigned sub-role
// may read or post in a conversation they are not a party to.
const isAssignedAdmin = (user: any): boolean => {
  const role = String(user?.role || '').toLowerCase();
  return (role === 'admin' || role === 'super_admin') && !!user?.admin_role;
};

// The other party's number is never part of a chat payload: calls go through
// the masked bridge. Only an assigned admin sees it.
const withoutPhones = <T extends { customer?: any; provider?: any }>(conv: T): T => ({
  ...conv,
  customer: conv.customer ? { id: conv.customer.id, name: conv.customer.name } : conv.customer,
  provider: conv.provider ? { id: conv.provider.id, name: conv.provider.name } : conv.provider,
});

// ─── USER / PROVIDER APIS ───────────────────────────────────────────────────

export const getConversations = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const user = (req as any).user;
    const userId = user?._id || user?.id;
    if (!userId) {
      sendError(res, 401, 'Not authorized', ErrorCodes.UNAUTHORIZED);
      return;
    }
    const admin = isAssignedAdmin(user);
    const bookingId = req.query.booking_id as string;

    if (bookingId) {
      const conv = await ChatRepository.findConversationByIdOrBooking(bookingId);
      if (!conv) {
        sendSuccess(res, 200, 'Conversations retrieved', []);
        return;
      }
      if (admin) {
        sendSuccess(res, 200, 'Conversations retrieved', [conv]);
        return;
      }
      if (!(await ChatRepository.isParticipant(conv.id, String(userId)))) {
        sendError(res, 403, 'Not authorized for this conversation', ErrorCodes.FORBIDDEN);
        return;
      }
      sendSuccess(res, 200, 'Conversations retrieved', [withoutPhones(conv)]);
      return;
    }

    const conversations = await ChatRepository.findUserConversations(String(userId), String(user?.role || 'customer'));
    sendSuccess(res, 200, 'Conversations retrieved', admin ? conversations : conversations.map(withoutPhones));
  } catch (err) {
    next(err);
  }
};

export const getConversationMessages = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const conversationId = req.params.conversationId as string;
    const page = Math.max(1, Math.floor(Number(req.query.page)) || 1);
    const limit = Math.min(100, Math.max(1, Math.floor(Number(req.query.limit)) || 50));
    const user = (req as any).user;
    const userId = user?._id || user?.id;
    if (!userId) {
      sendError(res, 401, 'Not authorized', ErrorCodes.UNAUTHORIZED);
      return;
    }

    const conv = await ChatRepository.findConversationByIdOrBooking(conversationId);
    if (!conv) {
      // No thread yet (nobody has written): an empty page, not an error.
      sendSuccess(res, 200, 'Messages retrieved', { messages: [], total: 0, page, limit });
      return;
    }
    if (!isAssignedAdmin(user) && !(await ChatRepository.isParticipant(conv.id, String(userId)))) {
      sendError(res, 403, 'Not authorized for this conversation', ErrorCodes.FORBIDDEN);
      return;
    }

    const { messages, total } = await ChatRepository.getMessages(conv.id, page, limit);
    sendSuccess(res, 200, 'Messages retrieved', { messages, total, page, limit });
  } catch (err) {
    next(err);
  }
};

export const sendMessage = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const conversationId = req.params.conversationId as string;
    const { media, bookingId } = req.body;
    const text = typeof req.body.text === 'string' ? req.body.text.trim() : '';
    const user = (req as any).user || {};
    const senderId = user._id || user.id;
    if (!senderId) {
      sendError(res, 401, 'Not authorized', ErrorCodes.UNAUTHORIZED);
      return;
    }
    const admin = isAssignedAdmin(user);
    const senderName = user.name || req.body.senderName || 'User';
    const senderRole = user.role === 'admin' ? 'admin' : (user.role === 'provider' ? 'provider' : 'customer');

    if (!text && !media) {
      sendError(res, 400, 'Message text or media attachment required', ErrorCodes.VALIDATION_ERROR);
      return;
    }
    if (text.length > MAX_MESSAGE_LENGTH) {
      sendError(res, 400, `Message is too long (max ${MAX_MESSAGE_LENGTH} characters)`, ErrorCodes.VALIDATION_ERROR);
      return;
    }

    // Resolve the conversation. Only the booking's customer, its assigned
    // professional or an assigned admin may post in it.
    let conv = await ChatRepository.findConversationByIdOrBooking(conversationId);
    if (conv) {
      if (!admin && !(await ChatRepository.isParticipant(conv.id, String(senderId)))) {
        sendError(res, 403, 'Not authorized for this conversation', ErrorCodes.FORBIDDEN);
        return;
      }
    } else {
      // First message: the thread is opened against a booking the caller is on.
      const bookingRef = String(bookingId || conversationId || '');
      const booking = admin
        ? await BookingRepository.findById(bookingRef)
        : await ChatRepository.findBookingForParty(bookingRef, String(senderId));
      if (!booking) {
        sendError(res, 404, 'Conversation not found', ErrorCodes.BOOKING_NOT_FOUND);
        return;
      }
      conv = await ChatRepository.findOrCreateConversation(
        String(booking.id),
        String(booking.user_id),
        booking.provider_id ? String(booking.provider_id) : undefined
      );
    }

    const modResult = scanContentForModeration(text);

    const message = await ChatRepository.addMessage({
      conversationId: conv.id,
      senderId: String(senderId),
      text,
      messageType: media ? 'image' : 'text',
      isIntervention: senderRole === 'admin',
      moderationFlag: modResult.isFlagged ? { reason: modResult.reasons.join(', '), riskScore: modResult.riskScore } : undefined,
    });

    if (modResult.isFlagged) {
      await ChatRepository.updateStatus(conv.id, 'flagged');
    }

    // Real-time socket events
    const socketPayload = {
      id: message.id,
      conversation_id: conv.id,
      senderId: String(senderId),
      senderName,
      senderRole,
      text,
      media,
      timestamp: message.created_at.toISOString(),
      status: 'delivered',
      isIntervention: senderRole === 'admin',
    };

    if (conv.customer?.id) {
      emitSocketEvent(conv.customer.id, 'new_chat_message', socketPayload);
    }
    if (conv.provider?.id) {
      emitSocketEvent(conv.provider.id, 'new_chat_message', socketPayload);
    }

    sendSuccess(res, 201, 'Message sent successfully', message);
  } catch (err) {
    next(err);
  }
};

export const markConversationRead = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { conversationId } = req.params;
    sendSuccess(res, 200, 'Conversation marked as read');
  } catch (err) {
    next(err);
  }
};

// ─── ADMIN APIS ─────────────────────────────────────────────────────────────

export const getAdminConversations = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const page = Number(req.query.page) || 1;
    const limit = Math.min(Number(req.query.limit) || 20, 50);
    const status = req.query.status as string;

    const { conversations, total } = await ChatRepository.findAdminConversations({
      status,
      page,
      limit,
    });

    sendSuccess(res, 200, 'Admin conversations retrieved', {
      conversations,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    });
  } catch (err) {
    next(err);
  }
};

export const sendAdminIntervention = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const conversationId = req.params.conversationId as string;
    const { message: text } = req.body;
    const user = (req as any).user || {};

    if (!text?.trim()) {
      sendError(res, 400, 'Intervention message text is required', ErrorCodes.VALIDATION_ERROR);
      return;
    }

    const message = await ChatRepository.addMessage({
      conversationId,
      senderId: user._id || user.id || 'admin_user',
      text,
      messageType: 'system',
      isIntervention: true,
    });

    const conv = await ChatRepository.findConversationByIdOrBooking(conversationId);
    if (conv) {
      const socketPayload = {
        id: message.id,
        conversation_id: conv.id,
        senderId: 'SYSTEM_ADMIN',
        senderName: 'BharatClap Support',
        senderRole: 'admin',
        text,
        timestamp: message.created_at.toISOString(),
        isIntervention: true,
      };
      if (conv.customer?.id) emitSocketEvent(conv.customer.id, 'new_chat_message', socketPayload);
      if (conv.provider?.id) emitSocketEvent(conv.provider.id, 'new_chat_message', socketPayload);
    }

    sendSuccess(res, 201, 'Admin intervention sent', message);
  } catch (err) {
    next(err);
  }
};

export const getModerationQueue = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const page = Number(req.query.page) || 1;
    const limit = Math.min(Number(req.query.limit) || 20, 50);

    const { conversations, total } = await ChatRepository.findAdminConversations({
      status: 'flagged',
      page,
      limit,
    });

    sendSuccess(res, 200, 'Moderation queue retrieved', {
      queue: conversations,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    });
  } catch (err) {
    next(err);
  }
};

export const resolveModerationAlert = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const conversationId = req.params.conversationId as string;
    await ChatRepository.updateStatus(conversationId, 'resolved');
    sendSuccess(res, 200, 'Moderation alert resolved');
  } catch (err) {
    next(err);
  }
};

export const addModerationNote = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { conversationId } = req.params;
    sendSuccess(res, 200, 'Moderation note added');
  } catch (err) {
    next(err);
  }
};

export const getChatAnalytics = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const stats = await ChatRepository.getChatStats();
    sendSuccess(res, 200, 'Chat analytics retrieved', {
      totalConversations: stats.totalCount,
      activeConversations: stats.activeCount,
      flaggedConversations: stats.flaggedCount,
      resolvedConversations: stats.resolvedCount,
    });
  } catch (err) {
    next(err);
  }
};

export const getAdminChatStats = getChatAnalytics;
export const adminIntervene = sendAdminIntervention;
export const adminModerate = resolveModerationAlert;


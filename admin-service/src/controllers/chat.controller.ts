import { Request, Response } from 'express';
import { ChatService } from '../services/chat.service';
import { AuditLogger } from '../logger/auditLogger';
import { sendInternalServerError } from '../utils/errorResponse';

const MODERATION_ACTIONS = ['warn', 'mute', 'close', 'flag', 'unflag', 'delete_message'];

function badRequest(res: Response, message: string, correlationId: string): void {
  res.status(400).json({ success: false, message, errorCode: 'VALIDATION_ERROR', correlationId, timestamp: new Date().toISOString() });
}

export class ChatController {
  static async getChatDashboard(req: Request, res: Response): Promise<void> {
    try {
      const data = await ChatService.getChatDashboard((req as any).accessToken);
      res.status(200).json({
        success: true,
        message: 'Chat Dashboard loaded successfully',
        timestamp: new Date().toISOString(),
        correlationId: (req as any).correlationId || `corr_${Date.now()}`,
        data
      });
    } catch (err: any) {
      sendInternalServerError(req, res, 'Failed to load Chat Dashboard', err, 'CHAT_ERROR');
    }
  }

  static async getConversations(req: Request, res: Response): Promise<void> {
    try {
      const data = await ChatService.getAdminConversations(req.query, (req as any).accessToken);
      res.status(200).json({
        success: true,
        message: 'Conversations loaded successfully',
        timestamp: new Date().toISOString(),
        correlationId: (req as any).correlationId || `corr_${Date.now()}`,
        data
      });
    } catch (err: any) {
      sendInternalServerError(req, res, 'Failed to load conversations', err, 'CHAT_CONVERSATIONS_ERROR');
    }
  }

  static async intervene(req: Request, res: Response): Promise<void> {
    const correlationId = (req as any).correlationId || `corr_${Date.now()}`;
    try {
      const conversationId = req.params.conversationId as string;
      const { message } = req.body || {};
      const adminId = (req as any).user?.id || 'unknown';
      // Server-side identity only — client-supplied adminName is ignored
      const adminName = (req as any).user?.name || 'Administrator';

      if (typeof message !== 'string' || !message.trim() || message.length > 5000) {
        badRequest(res, 'message must be a non-empty string (max 5000 chars)', correlationId);
        return;
      }

      const data = await ChatService.interveneInConversation(conversationId, message.trim(), adminName, (req as any).accessToken);

      AuditLogger.log({
        adminId,
        action: 'CHAT_INTERVENE',
        resource: `Conversation:${conversationId}`,
        newValue: message,
        ip: req.ip || '127.0.0.1',
        browser: req.headers['user-agent'] || 'Browser',
        correlationId
      });

      res.status(200).json({
        success: true,
        message: 'Admin intervention sent successfully',
        timestamp: new Date().toISOString(),
        correlationId,
        data
      });
    } catch (err: any) {
      if (err?.status === 400) {
        res.status(400).json({ success: false, message: err.message, errorCode: err.errorCode || 'VALIDATION_ERROR', correlationId, timestamp: new Date().toISOString() });
        return;
      }
      sendInternalServerError(req, res, 'Failed to send admin intervention', err, 'CHAT_INTERVENE_ERROR');
    }
  }

  static async moderate(req: Request, res: Response): Promise<void> {
    const correlationId = (req as any).correlationId || `corr_${Date.now()}`;
    try {
      const conversationId = req.params.conversationId as string;
      const { action, note, messageId } = req.body || {};
      const adminId = (req as any).user?.id || 'unknown';

      if (typeof action !== 'string' || !MODERATION_ACTIONS.includes(action.toLowerCase())) {
        badRequest(res, `action must be one of: ${MODERATION_ACTIONS.join(', ')}`, correlationId);
        return;
      }
      if (note != null && (typeof note !== 'string' || note.length > 2000)) {
        badRequest(res, 'note must be a string (max 2000 chars)', correlationId);
        return;
      }

      const data = await ChatService.moderateConversation(conversationId, action.toLowerCase(), {
        note: note ?? undefined,
        messageId: messageId ?? undefined,
        authorization: (req as any).accessToken,
      });

      AuditLogger.log({
        adminId,
        action: `CHAT_MODERATE_${action.toUpperCase()}`,
        resource: `Conversation:${conversationId}`,
        newValue: note || action,
        ip: req.ip || '127.0.0.1',
        browser: req.headers['user-agent'] || 'Browser',
        correlationId
      });

      res.status(200).json({
        success: true,
        message: `Moderation action '${action}' applied successfully`,
        timestamp: new Date().toISOString(),
        correlationId,
        data
      });
    } catch (err: any) {
      sendInternalServerError(req, res, 'Failed to apply moderation action', err, 'CHAT_MODERATE_ERROR');
    }
  }
}

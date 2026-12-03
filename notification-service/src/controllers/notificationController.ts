import { Request, Response } from 'express';
import { NotificationRepository } from '../repositories/notificationRepository';
import { AuthRequest } from '../middleware/authMiddleware';
import { notificationQueue } from '../config/queue';
import { enqueueEmail } from '../config/emailQueue';
import { renderEmail, emailTemplates } from '../utils/emailLayout';
import { EmailRepository } from '../repositories/emailRepository';
import { getInternalServiceKey } from '@bharatclap/shared';

/** Maps the authenticated principal to the notification recipient vocabulary. */
const tokenRole = (req: AuthRequest): 'customer' | 'provider' | 'admin' => {
  if (req.user?.role === 'provider') return 'provider';
  if (req.user?.role === 'admin' || req.user?.role === 'super_admin') return 'admin';
  return 'customer';
};

// @desc    Get user notifications
// @route   GET /api/notifications?since=ISO8601&page=1&limit=20
// @access  Private
export const getNotifications = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 20;
    const userRole = req.user?.role === 'provider' ? 'provider' : 'customer';
    // Defensive: clients have shipped with a literal 'since=lastSync' URL. An
    // unparseable cursor must not 500 the whole feed — ignore it and return the
    // full first page instead.
    const sinceRaw = typeof req.query.since === 'string' ? req.query.since.trim() : '';
    const parsedSince = sinceRaw ? new Date(sinceRaw) : undefined;
    const since = parsedSince && !isNaN(parsedSince.getTime()) ? parsedSince : undefined;

    const { notifications, total } = await NotificationRepository.findUserNotifications({
      userId: String(req.user?._id),
      role: userRole,
      since,
      page,
      limit,
    });

    res.json({ data: notifications, total, page, limit, pages: Math.ceil(total / limit) });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get admin notifications
// @route   GET /api/notifications/admin
// @access  Private/Admin
export const getAdminNotifications = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 20;

    const { notifications, total } = await NotificationRepository.findAdminNotifications({
      page,
      limit,
    });

    res.json({ data: notifications, total, page, limit, pages: Math.ceil(total / limit) });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Mark notification as read
// @route   PUT /api/notifications/:id/read
// @access  Private
export const markAsRead = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    // Role is required so fan-out rows can be acknowledged via a per-user receipt.
    const notification = await NotificationRepository.markAsRead(
      req.params.id as string,
      String(req.user?._id),
      false,
      tokenRole(req)
    );

    if (!notification) {
      res.status(404).json({ message: 'Notification not found' });
      return;
    }

    res.json(notification);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Delete notification
// @route   DELETE /api/notifications/:id
// @access  Private
export const deleteNotification = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    // Fan-out rows are dismissed per user instead of being deleted for everyone.
    const success = await NotificationRepository.deleteNotification(
      req.params.id as string,
      String(req.user?._id),
      false,
      tokenRole(req)
    );

    if (!success) {
      res.status(404).json({ message: 'Notification not found' });
      return;
    }

    res.json({ message: 'Notification removed' });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Mark admin notification as read
// @route   PUT /api/notifications/admin/:id/read
// @access  Private/Admin
export const markAdminAsRead = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const notification = await NotificationRepository.markAsRead(req.params.id as string, undefined, true);

    if (!notification) {
      res.status(404).json({ message: 'Notification not found' });
      return;
    }

    res.json(notification);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Delete admin notification
// @route   DELETE /api/notifications/admin/:id
// @access  Private/Admin
export const deleteAdminNotification = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const success = await NotificationRepository.deleteNotification(req.params.id as string, undefined, true);

    if (!success) {
      res.status(404).json({ message: 'Notification not found' });
      return;
    }

    res.json({ message: 'Notification removed' });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Create notification (Internal/Admin)
// @route   POST /api/notifications
// @access  Private/Admin or Internal
export const createNotification = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { recipient_id, recipient_type, title, message, type, metadata } = req.body;

    // This endpoint can write a fan-out row for every user (recipient_id omitted
    // => 0-UUID). Only internal services / admins reach it (see internalOrAdmin),
    // and only admins may mint a broadcast row.
    const isBroadcast = !recipient_id;
    const callerIsAdmin = req.user?.role === 'admin' || req.user?.role === 'super_admin';
    if (isBroadcast && req.user && !callerIsAdmin) {
      res.status(403).json({ message: 'Only admins can create a broadcast notification' });
      return;
    }
    if (!title || !message) {
      res.status(400).json({ message: 'Title and message are required' });
      return;
    }

    const notification = await NotificationRepository.createNotification({
      recipient_id: recipient_id || undefined,
      recipient_type: recipient_type || 'customer',
      title,
      message,
      type: type || 'system_alert',
      metadata,
    });

    // Forward to provider-service for Socket.io delivery
    if (recipient_id) {
      const PROVIDER_SERVICE_URL = process.env.PROVIDER_SERVICE_URL || 'http://127.0.0.1:5003';
      const internalKey = getInternalServiceKey();
      const importAxios = (await import('axios')).default;
      const eventName = recipient_type === 'Provider' || recipient_type === 'provider' ? 'provider_notification' : 'user_notification';

      importAxios.post(`${PROVIDER_SERVICE_URL}/api/internal/emit`, {
        userId: recipient_id,
        event: eventName,
        data: {
          _id: notification._id,
          recipient_id,
          recipient_type,
          title,
          message,
          type: type || 'system_alert',
          metadata,
          is_read: false,
          createdAt: notification.createdAt,
        }
      }, {
        headers: { 'x-internal-service-key': internalKey }
      }).catch(err => {
        console.error('[NOTIFICATION SOCKET EMIT ERROR]', err.message);
      });
    }

    res.status(201).json(notification);
  } catch (error: any) {
    res.status(400).json({ message: error.message });
  }
};

// @desc    Enqueue asynchronous notification job (Email/SMS)
// @route   POST /api/notifications/enqueue
// @access  Public/Internal
export const enqueueNotification = async (req: Request, res: Response): Promise<void> => {
  try {
    const { type, recipient, title, body, metadata } = req.body;

    if (!type || !recipient) {
      res.status(400).json({ message: 'Type (email/sms) and recipient are required parameters' });
      return;
    }

    const job = await notificationQueue.add('send-notification', {
      type,
      recipient,
      title: title || 'Service Alert',
      body,
      metadata: metadata || {}
    });

    res.status(202).json({
      message: 'Notification successfully enqueued for asynchronous dispatch',
      jobId: job.id
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Enqueue a transactional email through the central email pipeline
// @route   POST /api/notifications/email
// @access  Internal/Admin
//
// The single entry point every service should use to send email. Content may be
// supplied as raw html/text or as a named templateKey; the send is retried,
// deduplicated (idempotencyKey) and recorded in notification.email_deliveries.
export const sendEmailNotification = async (req: Request, res: Response): Promise<void> => {
  try {
    const {
      to, subject, html, text, templateKey, templateData,
      replyTo, from, idempotencyKey, metadata,
    } = req.body;

    if (!to || !subject) {
      res.status(400).json({ message: "'to' and 'subject' are required" });
      return;
    }

    let bodyHtml: string | undefined = html;
    let bodyText: string | undefined = text;

    if (!bodyHtml && templateKey) {
      if (templateKey === 'providerWelcome') {
        const r = emailTemplates.providerWelcome(templateData?.providerName || 'Provider');
        bodyHtml = r.html; bodyText = r.text;
      } else if (templateKey === 'passwordChanged') {
        const r = emailTemplates.passwordChanged(templateData?.fullName);
        bodyHtml = r.html; bodyText = r.text;
      } else if (templateKey === 'generic') {
        const r = emailTemplates.generic(templateData?.heading || subject, templateData?.bodyHtml || '');
        bodyHtml = r.html; bodyText = r.text;
      }
    }

    // Only plain text supplied: still wrap it in the branded layout + text part.
    if (!bodyHtml && bodyText) {
      const r = renderEmail({
        heading: subject,
        bodyHtml: `<p>${String(bodyText).replace(/\n/g, '<br/>')}</p>`,
        bodyText,
      });
      bodyHtml = r.html;
    }

    if (!bodyHtml && !bodyText) {
      res.status(400).json({ message: 'Provide html, text, or a valid templateKey' });
      return;
    }

    const result = await enqueueEmail({
      to,
      subject,
      html: bodyHtml as string,
      text: bodyText,
      replyTo,
      from,
      templateKey: templateKey || null,
      idempotencyKey: idempotencyKey || null,
      metadata: metadata || {},
    });

    const message = result.duplicate
      ? 'Email already queued (idempotent)'
      : result.dispatched
        ? 'Email queued for delivery'
        : 'Email recorded but not dispatched (queue unavailable)';
    res.status(202).json({
      message,
      ...result,
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Recent failed/stuck email sends (operational monitoring)
// @route   GET /api/notifications/email/stuck
// @access  Admin
export const listStuckEmails = async (req: Request, res: Response): Promise<void> => {
  try {
    const rows = await EmailRepository.listStuck(Number(req.query.limit) || 50);
    res.json({ data: rows, total: rows.length });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Mark notification as delivered (set delivered_at timestamp)
// @route   PUT /api/notifications/:id/delivered
// @access  Private
export const markAsDelivered = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const notification = await NotificationRepository.markAsRead(req.params.id as string, String(req.user?._id), false, tokenRole(req));
    if (!notification) {
      res.status(404).json({ message: 'Notification not found or already delivered' });
      return;
    }
    res.json(notification);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Mark all user notifications as seen
// @route   PUT /api/notifications/seen
// @access  Private
export const markAsSeen = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const modified = await NotificationRepository.markAllAsSeen(String(req.user?._id), tokenRole(req));
    res.json({ message: 'Notifications marked as seen', modified });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

import { Request, Response } from 'express';
import { CampaignRepository } from '../repositories/campaignRepository';
import { NotificationRepository } from '../repositories/notificationRepository';
import { fcmService } from '../services/fcmService';
import { AuthRequest } from '../middleware/authMiddleware';
import { getInternalServiceKey } from '@bharatclap/shared';

export const ALLOWED_SOUNDS = ['default', 'bharatclap_alert', 'partner_job_alert', 'silent'] as const;
export type AllowedSound = typeof ALLOWED_SOUNDS[number];

/**
 * Validates requested sound identifier against server whitelist.
 * Rejects arbitrary files/URLs/paths server-side with 400 Bad Request.
 */
export function validateSoundIdentifier(sound?: any): { valid: boolean; normalized: AllowedSound; error?: string } {
  if (sound === undefined || sound === null || sound === '') {
    return { valid: true, normalized: 'default' };
  }
  if (typeof sound !== 'string') {
    return { valid: false, normalized: 'default', error: 'Sound identifier must be a string' };
  }
  const s = sound.toLowerCase().trim();
  // Backward compatibility aliases
  if (s === 'booking') return { valid: true, normalized: 'bharatclap_alert' };
  if (s === 'job_alert') return { valid: true, normalized: 'partner_job_alert' };

  if ((ALLOWED_SOUNDS as readonly string[]).includes(s)) {
    return { valid: true, normalized: s as AllowedSound };
  }
  return {
    valid: false,
    normalized: 'default',
    error: `Invalid sound '${sound}'. Only allowed sounds are: ${ALLOWED_SOUNDS.join(', ')}`,
  };
}

/**
 * Resolves Android/iOS notification channel strictly based on notification type.
 * NEVER infers channel from title, body, campaign name, or sound.
 */
export function resolveChannelByType(type?: string): string {
  const norm = (type || '').toUpperCase().trim();
  // Emergency alerts get their own channel so they are NOT delivered on the
  // muteable 'General Notifications' channel used by promos. The _v2 suffix is
  // deliberate: Android fixes a channel's sound/importance at creation time, and
  // v1 shipped without the custom tone, so the id had to change.
  if (norm === 'EMERGENCY') return 'bharatclap_emergency_v2';
  if (norm === 'CONTENT_UPDATE' || norm === 'BANNER_UPDATE') return 'bharatclap_silent';
  if (norm === 'JOB' || norm === 'JOB_ALERT' || norm === 'JOB_ASSIGNED' || norm === 'NEW_JOB') return 'bharatclap_partner_jobs_v2';
  if (norm === 'BOOKING' || norm === 'BOOKING_CONFIRMED' || norm === 'BOOKING_STATUS' || norm === 'BOOKING_ALERT') return 'bharatclap_booking';
  if (norm === 'PAYMENT' || norm === 'WALLET' || norm === 'PAYOUT' || norm === 'REFUND' || norm === 'PAYMENT_ALERT') return 'bharatclap_payment';
  if (norm === 'TRANSACTIONAL') return 'bharatclap_general';
  if (norm === 'MARKETING' || norm === 'PROMOTIONAL' || norm === 'ANNOUNCEMENT' || norm === 'SYSTEM') return 'bharatclap_general';
  return 'bharatclap_general';
}

/**
 * Enforces server-side sound consistency and silent update rules.
 * - CONTENT_UPDATE and BANNER_UPDATE are ALWAYS silent regardless of Admin input.
 * - Visible notifications strictly follow Type -> Channel -> Sound mapping.
 */
export function enforceConsistentSound(
  type?: string,
  requestedSound: string = 'default',
  soundEnabled: boolean = true
): {
  sound_enabled: boolean;
  sound: AllowedSound;
  channel: string;
} {
  const norm = (type || '').toUpperCase().trim();
  const channel = resolveChannelByType(type);

  // Emergency alerts can never be silenced or downgraded, whatever the caller asks.
  if (norm === 'EMERGENCY') {
    return {
      sound_enabled: true,
      sound: 'bharatclap_alert',
      channel: 'bharatclap_emergency_v2',
    };
  }

  // 1. Silent content updates server-side enforcement
  if (norm === 'CONTENT_UPDATE' || norm === 'BANNER_UPDATE') {
    return {
      sound_enabled: false,
      sound: 'silent',
      channel: 'bharatclap_silent',
    };
  }

  // If sound disabled or requested silent
  if (!soundEnabled || requestedSound === 'silent') {
    return {
      sound_enabled: false,
      sound: 'silent',
      channel,
    };
  }

  let effectiveSound = requestedSound as AllowedSound;

  // 2. Sound/Channel consistency matrix
  if (channel === 'bharatclap_emergency_v2') {
    effectiveSound = 'bharatclap_alert';
  } else if (channel === 'bharatclap_partner_jobs_v2') {
    if (effectiveSound !== 'default' && effectiveSound !== 'silent') {
      effectiveSound = 'partner_job_alert';
    }
  } else if (channel === 'bharatclap_booking') {
    if (effectiveSound !== 'default' && effectiveSound !== 'silent') {
      effectiveSound = 'bharatclap_alert';
    }
  } else if (channel === 'bharatclap_payment') {
    if (effectiveSound !== 'silent') {
      effectiveSound = 'default';
    }
  } else {
    // General / Marketing / Promotional / Announcement / System
    // Disallow partner siren for marketing notifications
    if (effectiveSound === 'partner_job_alert') {
      effectiveSound = 'bharatclap_alert';
    }
  }

  return {
    sound_enabled: true,
    sound: effectiveSound,
    channel,
  };
}

export interface CampaignDispatchSummary {
  started_at: string;
  finished_at?: string;
  recipients: number;
  deliveries_recorded: number;
  delivered: number;
  failed: number;
  in_app: Record<string, boolean>;
  transports: {
    socket: { ok: boolean; detail?: string };
    push: Array<{ topic: string; ok: boolean; mock?: boolean; detail?: string }>;
  };
  errors: string[];
}

/**
 * Fans a campaign out to the ecosystem and reports what actually happened.
 *
 * Fixes the previous behaviour where the campaign was marked 'sent' with
 * delivered_count = recipients_count before a single transport had accepted
 * anything, so the operator could not tell a successful broadcast from a
 * completely silent failure.
 */
export async function dispatchCampaignToEcosystem(campaign: any): Promise<CampaignDispatchSummary> {
  const { title, message, app, type, action_type, action_value, image_url, sound_enabled, sound } = campaign;
  const consistency = enforceConsistentSound(type, sound || 'default', sound_enabled !== false);
  const isSilent = type === 'CONTENT_UPDATE' || type === 'BANNER_UPDATE' || !consistency.sound_enabled || consistency.sound === 'silent';
  const effectiveSoundEnabled = consistency.sound_enabled;
  const effectiveSound = consistency.sound;
  const channelId = consistency.channel;

  const summary: CampaignDispatchSummary = {
    started_at: new Date().toISOString(),
    recipients: 0,
    deliveries_recorded: 0,
    delivered: 0,
    failed: 0,
    in_app: {},
    transports: { socket: { ok: false }, push: [] },
    errors: [],
  };

  const metadata = {
    campaign_id: campaign.id,
    action: action_type || 'open_home',
    action_value: action_value || '',
    image_url: image_url || '',
    type: type || 'PROMOTIONAL',
    notification_type: type || 'PROMOTIONAL',
    channel_id: channelId,
    sound: effectiveSound,
    sound_enabled: effectiveSoundEnabled ? 'true' : 'false',
  };

  // 1. Recipient-level delivery ledger, streamed in keyset chunks so a large
  //    audience never has to fit in memory and a partial run is still auditable.
  try {
    summary.recipients = await CampaignRepository.streamAudience(
      app,
      campaign.audience_type || 'all',
      campaign.audience_filter,
      async (chunk) => {
        summary.deliveries_recorded += await CampaignRepository.recordDeliveries(campaign.id, chunk, 'queued');
      }
    );
  } catch (err: any) {
    summary.errors.push(`audience_fanout_failed: ${err.message}`);
  }

  // 2. In-App Notification Store (for polling & offline sync)
  // Strict App separation: Customer only receives customer notifications, Partner only receives partner notifications.
  const recipientTypes: Array<'customer' | 'provider'> = app === 'both'
    ? ['customer', 'provider']
    : [app === 'provider' || app === 'partner' ? 'provider' : 'customer'];

  for (const recipientType of recipientTypes) {
    try {
      await NotificationRepository.createNotification({
        recipient_id: '00000000-0000-0000-0000-000000000000',
        recipient_type: recipientType,
        title,
        message,
        type,
        metadata,
      });
      summary.in_app[recipientType] = true;
    } catch (err: any) {
      summary.in_app[recipientType] = false;
      summary.errors.push(`in_app_${recipientType}_failed: ${err.message}`);
    }
  }

  // 3. Ledger truth: a recipient is only 'delivered' when the in-app feed (the
  //    only transport the apps actually read today) accepted the fan-out row.
  const inAppAccepted = recipientTypes.some(rt => summary.in_app[rt] === true);
  if (summary.deliveries_recorded > 0) {
    summary.delivered = inAppAccepted
      ? await CampaignRepository.transitionDeliveries(campaign.id, 'queued', 'delivered')
      : await CampaignRepository.transitionDeliveries(campaign.id, 'queued', 'failed', 'in_app_store_failed');
    summary.failed = inAppAccepted ? 0 : summary.deliveries_recorded;
  }

  // 4. Real-time Socket.io broadcast to connected active clients
  const PROVIDER_SERVICE_URL = process.env.PROVIDER_SERVICE_URL || 'http://127.0.0.1:5003';
  try {
    // Resolved inside the try: a missing key must not abort a dispatch whose
    // in-app fan-out already succeeded.
    const internalKey = getInternalServiceKey();
    const importAxios = (await import('axios')).default;
    const socketRes = await importAxios.post(
      `${PROVIDER_SERVICE_URL}/api/internal/emit-broadcast`,
      {
        channel: app === 'provider' || app === 'partner' ? 'providers' : app === 'customer' ? 'customers' : 'all',
        event: isSilent ? 'content_invalidation' : 'custom_notification',
        data: {
          title,
          message,
          type,
          metadata,
          createdAt: new Date().toISOString(),
        },
      },
      { headers: { 'x-internal-service-key': internalKey }, timeout: 4000 }
    );
    summary.transports.socket = { ok: socketRes.status >= 200 && socketRes.status < 300 };
  } catch (err: any) {
    // Recorded instead of swallowed: the operator must see that realtime was skipped.
    summary.transports.socket = { ok: false, detail: err?.response?.status ? `HTTP ${err.response.status}` : err.message };
    summary.errors.push(`socket_broadcast_failed: ${summary.transports.socket.detail}`);
  }

  // 5. FCM Authoritative Push Broadcast (handles Foreground, Background, and Terminated app states)
  const targetTopics = app === 'both' ? ['topic_customer', 'topic_provider'] : [app === 'provider' || app === 'partner' ? 'topic_provider' : 'topic_customer'];

  for (const topic of targetTopics) {
    try {
      const result = await fcmService.sendPushNotification({
        // Addressed as a topic: the apps call subscribeToTopic() on login, and
        // the legacy endpoint used to receive a raw topic string as a 'token'.
        topic,
        title: isSilent ? '' : title,
        body: isSilent ? '' : message,
        isSilent,
        channelId,
        sound: effectiveSound,
        soundEnabled: effectiveSoundEnabled,
        data: {
          campaign_id: campaign.id,
          action: action_type || 'open_home',
          action_value: action_value || '',
          image_url: image_url || '',
          notification_type: type || 'PROMOTIONAL',
          channel_id: channelId,
          sound: effectiveSound,
          sound_enabled: effectiveSoundEnabled ? 'true' : 'false',
        },
      });
      summary.transports.push.push({
        topic,
        ok: result.success,
        mock: (result as any).mock === true,
        detail: result.failureReason,
      });
      if (!result.success) summary.errors.push(`push_${topic}_failed: ${result.failureReason}`);
    } catch (err: any) {
      summary.transports.push.push({ topic, ok: false, detail: err.message });
      summary.errors.push(`push_${topic}_failed: ${err.message}`);
    }
  }

  summary.finished_at = new Date().toISOString();
  return summary;
}

/**
 * Runs a campaign dispatch outside the HTTP request path and persists the real
 * outcome (status, counters, per-transport summary, failure reason).
 */
export async function runCampaignDispatch(campaignId: string): Promise<void> {
  const campaign = await CampaignRepository.getCampaignById(campaignId);
  if (!campaign) return;

  await CampaignRepository.updateCampaign(campaignId, { status: 'sending' });

  try {
    const summary = await dispatchCampaignToEcosystem(campaign);
    await CampaignRepository.syncCampaignCounters(campaignId);

    const nothingDelivered = summary.delivered === 0 && summary.deliveries_recorded > 0;
    await CampaignRepository.updateCampaign(campaignId, {
      status: nothingDelivered ? 'failed' : 'sent',
      sent_at: new Date(),
      delivery_summary: summary,
      failure_reason: summary.errors.length > 0 ? summary.errors[0] : undefined,
    });
  } catch (err: any) {
    console.error('[campaignController] dispatch failed:', err.message);
    await CampaignRepository.updateCampaign(campaignId, {
      status: 'failed',
      failure_reason: err.message,
      delivery_summary: { errors: [err.message], finished_at: new Date().toISOString() },
    }).catch(() => {});
  }
}

// @desc    Create or schedule campaign
// @route   POST /api/notifications/campaigns
// @access  Private/Admin
export const createCampaign = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const {
      title,
      message,
      app,
      audience_type,
      audience,
      audience_filter,
      filter,
      type,
      action_type,
      action_value,
      image_url,
      sound_enabled,
      sound,
      status,
      scheduled_at,
      expires_in_minutes,
    } = req.body;

    if (!title || !message) {
      res.status(400).json({ message: 'Title and message are required fields' });
      return;
    }
    if (String(title).length > 255) {
      res.status(400).json({ message: 'Title must be 255 characters or fewer' });
      return;
    }
    if (String(message).length > 2000) {
      res.status(400).json({ message: 'Message must be 2000 characters or fewer' });
      return;
    }

    // Idempotency: a retried/double-clicked send must not fan out twice.
    const idempotencyKey = (req.header('Idempotency-Key') || req.body.idempotency_key || '').toString().trim();
    if (idempotencyKey) {
      const existing = await CampaignRepository.findByIdempotencyKey(idempotencyKey);
      if (existing) {
        res.status(200).json({ ...existing, idempotent_replay: true });
        return;
      }
    }

    const soundValidation = validateSoundIdentifier(sound);
    if (!soundValidation.valid) {
      res.status(400).json({ message: soundValidation.error });
      return;
    }

    const consistency = enforceConsistentSound(type, soundValidation.normalized, sound_enabled !== false);

    const normalizedApp = app === 'partner' ? 'provider' : (app || 'customer');

    // `audience` is accepted as an alias of `audience_type` (the dashboard used to
    // send `audience`, which the server silently ignored, so targeting never worked).
    const normalizedAudienceType = audience_type || audience || 'all';
    const normalizedFilter = audience_filter || filter;

    const isImmediateSend = (!scheduled_at && status !== 'draft') || status === 'sending';

    // Cooldown: an identical immediate broadcast within 60s is almost certainly a
    // double submit or a retry, and mass alerts must not be sent twice.
    if (isImmediateSend && (normalizedApp === 'both' || type === 'EMERGENCY')) {
      const duplicate = await CampaignRepository.findRecentDuplicate(normalizedApp, title, message, 60);
      if (duplicate) {
        res.status(409).json({
          message: 'An identical broadcast was sent less than 60 seconds ago',
          campaign_id: duplicate.id,
        });
        return;
      }
    }

    const estimatedRecipients = await CampaignRepository.estimateAudience(
      normalizedApp,
      normalizedAudienceType,
      normalizedFilter
    );

    const initialStatus = status === 'draft' ? 'draft' : isImmediateSend ? 'sending' : 'scheduled';

    // Emergency banners must expire; other campaign types keep the previous
    // behaviour (no expiry) so promotional flows are unaffected.
    const isEmergency = String(type || '').toUpperCase() === 'EMERGENCY';
    const expiresInMinutes = Number(expires_in_minutes) > 0
      ? Number(expires_in_minutes)
      : (isEmergency ? 6 * 60 : 0);
    const expiresAt = expiresInMinutes > 0 ? new Date(Date.now() + expiresInMinutes * 60_000) : null;

    const campaign = await CampaignRepository.createCampaign({
      title,
      message,
      app: normalizedApp,
      audience_type: normalizedAudienceType,
      audience_filter: normalizedFilter,
      type: type || 'PROMOTIONAL',
      action_type: action_type || 'open_home',
      action_value,
      image_url,
      sound_enabled: consistency.sound_enabled,
      sound: consistency.sound,
      status: initialStatus,
      scheduled_at: isImmediateSend ? null : scheduled_at,
      recipients_count: estimatedRecipients,
      created_by: req.user?.name || 'Admin',
      created_by_id: (req.user as any)?._id,
      idempotency_key: idempotencyKey || undefined,
      expires_at: expiresAt,
    });

    if (isImmediateSend) {
      // Dispatch runs outside the request: a nationwide fan-out is not something
      // an HTTP request (or the admin's browser) should be waiting on.
      void runCampaignDispatch(campaign.id);
      res.status(202).json({ ...campaign, status: 'sending', queued: true });
      return;
    }

    res.status(201).json(campaign);
  } catch (error: any) {
    console.error('[campaignController] createCampaign error:', error.message);
    res.status(500).json({ message: error.message });
  }
};

// @desc    Send test notification
// @route   POST /api/notifications/campaigns/test
// @access  Private/Admin
export const sendTestNotification = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const {
      title,
      message,
      app,
      type,
      action_type,
      action_value,
      image_url,
      sound_enabled,
      sound,
      target_id,
      target_role,
      target_phone,
    } = req.body;

    if (!title || !message) {
      res.status(400).json({ message: 'Title and message are required' });
      return;
    }

    const soundValidation = validateSoundIdentifier(sound);
    if (!soundValidation.valid) {
      res.status(400).json({ message: soundValidation.error });
      return;
    }

    const consistency = enforceConsistentSound(type, soundValidation.normalized, sound_enabled !== false);
    const recipientType = target_role === 'partner' || target_role === 'provider' ? 'provider' : 'customer';
    const effectiveSoundEnabled = consistency.sound_enabled;
    const effectiveSound = consistency.sound;
    const channelId = consistency.channel;

    // 1. Create personal notification for the test target
    if (target_id) {
      await NotificationRepository.createNotification({
        recipient_id: target_id,
        recipient_type: recipientType,
        title: `[TEST] ${title}`,
        message,
        type: type || 'PROMOTIONAL',
        metadata: {
          is_test: true,
          action: action_type || 'open_home',
          action_value: action_value || '',
          image_url: image_url || '',
          channel_id: channelId,
          sound: effectiveSound,
          sound_enabled: effectiveSoundEnabled ? 'true' : 'false',
        },
      });

      // Socket emit to test user
      const PROVIDER_SERVICE_URL = process.env.PROVIDER_SERVICE_URL || 'http://127.0.0.1:5003';
      const internalKey = getInternalServiceKey();
      try {
        const importAxios = (await import('axios')).default;
        await importAxios.post(
          `${PROVIDER_SERVICE_URL}/api/internal/emit`,
          {
            userId: target_id,
            event: recipientType === 'provider' ? 'provider_notification' : 'user_notification',
            data: {
              title: `[TEST] ${title}`,
              message,
              type,
              createdAt: new Date().toISOString(),
            },
          },
          { headers: { 'x-internal-service-key': internalKey }, timeout: 3000 }
        ).catch(() => {});
      } catch (_) {}
    }

    // 2. FCM Push dispatch — only to the target user's registered devices.
    //    A topic send would push a "[TEST]" alert to every user on the platform.
    const pushResults: any[] = [];
    if (target_id) {
      const deviceTokens = await CampaignRepository.getActiveDeviceTokens(target_id, recipientType).catch(
        () => [] as string[]
      );
      for (const deviceToken of deviceTokens) {
        pushResults.push(
          await fcmService.sendPushNotification({
            token: deviceToken,
            title: `[TEST] ${title}`,
            body: message,
            channelId,
            sound: effectiveSound,
            soundEnabled: effectiveSoundEnabled,
            data: {
              action: action_type || 'open_home',
              action_value: action_value || '',
              image_url: image_url || '',
              channel_id: channelId,
              sound: effectiveSound,
              sound_enabled: effectiveSoundEnabled ? 'true' : 'false',
            },
          })
        );
      }
      if (deviceTokens.length === 0) {
        pushResults.push({ success: false, failureReason: 'No active device token for this user' });
      }
    } else {
      pushResults.push({ success: false, failureReason: 'No target user selected' });
    }

    const pushDelivered = pushResults.some((r) => r.success && !r.mock);
    const pushMocked = pushResults.some((r) => r.mock);

    res.json({
      success: true,
      delivered_to_device: pushDelivered,
      push_mock: pushMocked,
      push: pushResults,
      message: pushDelivered
        ? `Test notification delivered to ${target_phone || target_id || 'target device'}`
        : `In-app test notification created, but no push was delivered (${
            pushResults[0]?.failureReason || 'no target device'
          })`,
    });
  } catch (error: any) {
    console.error('[campaignController] sendTestNotification error:', error.message);
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get all campaigns with paging & stats
// @route   GET /api/notifications/campaigns
// @access  Private/Admin
export const getCampaigns = async (req: Request, res: Response): Promise<void> => {
  try {
    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 50;
    const status = req.query.status as string | undefined;

    const { data, total } = await CampaignRepository.getCampaigns({ status, page, limit });

    // Aggregate summary stats
    const [sentRes, schedRes, draftRes] = await Promise.all([
      CampaignRepository.getCampaigns({ status: 'sent', page: 1, limit: 1 }),
      CampaignRepository.getCampaigns({ status: 'scheduled', page: 1, limit: 1 }),
      CampaignRepository.getCampaigns({ status: 'draft', page: 1, limit: 1 }),
    ]);

    // Return array with properties attached for backwards & direct frontend compatibility
    const responseData: any = data;
    responseData.data = data;
    responseData.total = total;
    responseData.page = page;
    responseData.limit = limit;
    responseData.stats = {
      totalSent: sentRes.total,
      totalScheduled: schedRes.total,
      totalDrafts: draftRes.total,
    };

    res.json(responseData);
  } catch (error: any) {
    console.error('[campaignController] getCampaigns error:', error.message);
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get scheduled campaigns
// @route   GET /api/notifications/campaigns/scheduled
// @access  Private/Admin
export const getScheduledCampaigns = async (req: Request, res: Response): Promise<void> => {
  try {
    const { data } = await CampaignRepository.getCampaigns({ status: 'scheduled', page: 1, limit: 100 });
    res.json(data);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Send scheduled campaign immediately
// @route   POST /api/notifications/campaigns/:id/send-now
// @access  Private/Admin
export const sendCampaignNow = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const campaign = await CampaignRepository.getCampaignById(id);
    if (!campaign) {
      res.status(404).json({ message: 'Campaign not found' });
      return;
    }
    if (campaign.status === 'sending') {
      res.status(409).json({ message: 'Campaign is already being sent' });
      return;
    }
    if (campaign.status === 'sent') {
      res.status(409).json({ message: 'Campaign was already sent; create a new one instead' });
      return;
    }
    // Dispatch runs in the background and records the real outcome.
    void runCampaignDispatch(campaign.id);
    res.status(202).json({ success: true, queued: true, message: 'Campaign dispatch started' });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Estimate audience count
// @route   GET or POST /api/notifications/campaigns/estimate
// @access  Private/Admin
export const estimateAudience = async (req: Request, res: Response): Promise<void> => {
  try {
    const rawApp = (req.body?.app || req.query.app) as string;
    const app = rawApp === 'partner' ? 'provider' : (rawApp || 'customer');
    const audience_type = (req.body?.audience_type || req.body?.audience || req.query.audience || req.query.audience_type) as string;
    // The filter is a JSON object; it used to be read as a string and silently ignored.
    let filter: any = req.body?.audience_filter || req.body?.filter;
    if (!filter && req.query.filter) {
      try { filter = JSON.parse(String(req.query.filter)); } catch { filter = undefined; }
    }
    const count = await CampaignRepository.estimateAudience(app, audience_type || 'all', filter);
    res.json({ estimated_recipients: count, count });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get quick test targets
// @route   GET /api/notifications/test-targets
// @access  Private/Admin
export const getTestTargets = async (req: Request, res: Response): Promise<void> => {
  try {
    const role = req.query.role as string | undefined;
    const targets = await CampaignRepository.getTestTargets(role);
    res.json(targets);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Update campaign / cancel scheduled
// @route   PUT /api/notifications/campaigns/:id
// @access  Private/Admin
export const updateCampaign = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;

    const existing = await CampaignRepository.getCampaignById(id);
    if (!existing) {
      res.status(404).json({ message: 'Campaign not found' });
      return;
    }

    // A campaign that already fanned out is an audit record: its content and
    // audience must not be rewritten after the fact.
    const contentFields = ['title', 'message', 'app', 'audience_type', 'audience_filter', 'type', 'action_type', 'action_value', 'image_url'];
    if (['sent', 'sending'].includes(existing.status)) {
      const touched = contentFields.filter(f => req.body[f] !== undefined);
      if (touched.length > 0) {
        res.status(409).json({
          message: `Campaign is ${existing.status} and cannot be edited (${touched.join(', ')})`,
        });
        return;
      }
    }

    if (req.body.app === 'partner') {
      req.body.app = 'provider';
    }
    if (req.body.sound !== undefined) {
      const soundValidation = validateSoundIdentifier(req.body.sound);
      if (!soundValidation.valid) {
        res.status(400).json({ message: soundValidation.error });
        return;
      }
      req.body.sound = soundValidation.normalized;
    }
    if (req.body.type === 'CONTENT_UPDATE' || req.body.type === 'BANNER_UPDATE') {
      req.body.sound_enabled = false;
      req.body.sound = 'silent';
    }
    const campaign = await CampaignRepository.updateCampaign(id, req.body);
    if (!campaign) {
      res.status(404).json({ message: 'Campaign not found' });
      return;
    }
    res.json(campaign);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Delete or cancel campaign
// @route   DELETE /api/notifications/campaigns/:id
// @access  Private/Admin
export const deleteCampaign = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const existing = await CampaignRepository.getCampaignById(id);
    if (!existing) {
      res.status(404).json({ message: 'Campaign not found' });
      return;
    }

    if (existing.status === 'scheduled') {
      await CampaignRepository.cancelScheduledCampaign(id);
      res.json({ message: 'Scheduled campaign cancelled successfully' });
      return;
    }

    // Deleting a dispatched campaign would cascade its delivery ledger away and
    // destroy the only audit trail of who was notified.
    if (['sent', 'sending', 'failed'].includes(existing.status)) {
      res.status(409).json({
        message: `A ${existing.status} campaign cannot be deleted; it is the delivery audit record`,
      });
      return;
    }

    const success = await CampaignRepository.deleteCampaign(id);
    res.json({ message: 'Campaign deleted successfully' });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Track notification open event (analytics)
// @route   POST /api/notifications/track-open
// @access  Public / Authenticated
export const trackNotificationOpen = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { campaign_id, recipient_id } = req.body;
    if (!campaign_id) {
      res.status(400).json({ message: 'campaign_id is required' });
      return;
    }

    // Open tracking is an authenticated event: previously req.user was always
    // undefined (no protect middleware) so every open was recorded against the
    // all-users UUID and matched no delivery row.
    const userId = String(req.user?._id || recipient_id || '');
    if (!userId) {
      res.status(401).json({ message: 'Authentication required' });
      return;
    }

    await CampaignRepository.markDeliveryStatus(campaign_id, userId, 'opened');
    await CampaignRepository.syncCampaignCounters(campaign_id);

    res.json({ success: true, message: 'Notification open recorded' });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Register device FCM token
// @route   POST /api/notifications/register-token
// @access  Authenticated
export const registerDeviceToken = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { token, device_type } = req.body;
    if (!token) {
      res.status(400).json({ message: 'FCM token is required' });
      return;
    }

    // The auth middleware exposes the principal as `_id`; reading `id` here
    // meant every device registration was rejected with a 401.
    const userId = (req.user as any)?._id;
    const role = (req.user as any)?.role || 'customer';

    if (!userId) {
      res.status(401).json({ message: 'User authentication required' });
      return;
    }

    await CampaignRepository.registerDeviceToken(userId, role, token, device_type || 'android');
    res.json({ success: true, message: 'Device token registered successfully' });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// ── Templates ─────────────────────────────────────────────────────────

// @desc    Get templates
// @route   GET /api/notifications/templates
// @access  Private/Admin
export const getTemplates = async (req: Request, res: Response): Promise<void> => {
  try {
    const app = req.query.app as string | undefined;
    const templates = await CampaignRepository.getTemplates(app);
    res.json(templates);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Create template
// @route   POST /api/notifications/templates
// @access  Private/Admin
export const createTemplate = async (req: Request, res: Response): Promise<void> => {
  try {
    const template = await CampaignRepository.createTemplate(req.body);
    res.status(201).json(template);
  } catch (error: any) {
    res.status(400).json({ message: error.message });
  }
};

// @desc    Update template
// @route   PUT /api/notifications/templates/:id
// @access  Private/Admin
export const updateTemplate = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const template = await CampaignRepository.updateTemplate(id, req.body);
    if (!template) {
      res.status(404).json({ message: 'Template not found' });
      return;
    }
    res.json(template);
  } catch (error: any) {
    res.status(400).json({ message: error.message });
  }
};

// @desc    Delete template
// @route   DELETE /api/notifications/templates/:id
// @access  Private/Admin
export const deleteTemplate = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const success = await CampaignRepository.deleteTemplate(id);
    if (!success) {
      res.status(404).json({ message: 'Template not found' });
      return;
    }
    res.json({ message: 'Template deleted' });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

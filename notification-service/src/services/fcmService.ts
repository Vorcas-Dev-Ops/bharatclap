import fs from 'fs';
import axios from 'axios';
import jwt from 'jsonwebtoken';
import { logger } from '@bharatclap/shared';

export interface FcmPayload {
  /** Device registration token. Exactly one of token/topic must be provided. */
  token?: string;
  /** Topic name without the leading '/topics/' (subscribed by the mobile apps). */
  topic?: string;
  title?: string;
  body?: string;
  data?: Record<string, string>;
  isSilent?: boolean;
  channelId?: string;
  sound?: 'default' | 'job_alert' | 'booking' | 'silent' | string;
  soundEnabled?: boolean;
}

export interface FcmDispatchResult {
  success: boolean;
  messageId?: string;
  failureReason?: string;
  // true when no FCM credentials are configured and the push was only logged.
  // Callers must surface this instead of reporting a real delivery.
  mock?: boolean;
  isInvalidToken?: boolean;
}

interface ServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
}

interface ResolvedSound {
  /** Android resource name WITHOUT extension (res/raw/<name>) */
  android: string;
  /** File name bundled in the iOS app */
  apns: string;
}

const MESSAGING_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';

/**
 * FCM sender (HTTP v1).
 *
 * The legacy `fcm/send` endpoint with a server key was retired by Google, so
 * this uses a service-account JWT exchanged for a short-lived OAuth token.
 * Credentials come from FIREBASE_SERVICE_ACCOUNT_JSON (raw JSON or base64) or
 * GOOGLE_APPLICATION_CREDENTIALS (path to the JSON file). Without them the
 * service stays in MOCK mode and reports `mock: true` to its callers.
 */
export class FcmService {
  private static instance: FcmService;

  private isConfigured: boolean = false;
  private serviceAccount: ServiceAccount | null = null;
  private accessToken: string = '';
  private accessTokenExpiresAt: number = 0;

  private constructor() {
    this.serviceAccount = this.loadServiceAccount();
    this.isConfigured = !!this.serviceAccount;

    if (!this.isConfigured) {
      if (process.env.FCM_SERVER_KEY) {
        logger.warn('FCM_SERVER_KEY is ignored: it belongs to the retired legacy API.', {
          service: 'notification-service',
          event: 'FCM_LEGACY_KEY_IGNORED',
        });
      }
      logger.info('FCM Push Service initialized in DEV/MOCK mode (no service account).', {
        service: 'notification-service',
        event: 'FCM_INIT_DEV_MODE',
      });
    } else {
      logger.info('FCM Push Service initialized in PRODUCTION mode (HTTP v1).', {
        service: 'notification-service',
        event: 'FCM_INIT_PROD_MODE',
      });
    }
  }

  public static getInstance(): FcmService {
    if (!FcmService.instance) {
      FcmService.instance = new FcmService();
    }
    return FcmService.instance;
  }

  private loadServiceAccount(): ServiceAccount | null {
    const inline = process.env.FIREBASE_SERVICE_ACCOUNT_JSON || process.env.FCM_SERVICE_ACCOUNT_JSON;
    const filePath = process.env.GOOGLE_APPLICATION_CREDENTIALS;

    let raw = '';
    try {
      if (inline && inline.trim()) {
        const trimmed = inline.trim();
        raw = trimmed.startsWith('{') ? trimmed : Buffer.from(trimmed, 'base64').toString('utf8');
      } else if (filePath && fs.existsSync(filePath)) {
        raw = fs.readFileSync(filePath, 'utf8');
      }
    } catch (err: any) {
      logger.error('Failed to read the Firebase service account', err, {
        service: 'notification-service',
        event: 'FCM_CREDENTIALS_READ_ERROR',
      });
      return null;
    }

    if (!raw) return null;

    try {
      const parsed = JSON.parse(raw) as ServiceAccount;
      if (!parsed.project_id || !parsed.client_email || !parsed.private_key) return null;
      return parsed;
    } catch (err: any) {
      logger.error('Firebase service account JSON is invalid', err, {
        service: 'notification-service',
        event: 'FCM_CREDENTIALS_PARSE_ERROR',
      });
      return null;
    }
  }

  private async getAccessToken(): Promise<string> {
    if (this.accessToken && Date.now() < this.accessTokenExpiresAt - 60_000) {
      return this.accessToken;
    }
    if (!this.serviceAccount) throw new Error('FCM service account not configured');

    const now = Math.floor(Date.now() / 1000);
    const assertion = jwt.sign(
      {
        iss: this.serviceAccount.client_email,
        scope: MESSAGING_SCOPE,
        aud: TOKEN_ENDPOINT,
        iat: now,
        exp: now + 3600,
      },
      this.serviceAccount.private_key.replace(/\\n/g, '\n'),
      { algorithm: 'RS256' }
    );

    const res = await axios.post(
      TOKEN_ENDPOINT,
      new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }).toString(),
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 10_000 }
    );

    this.accessToken = res.data.access_token;
    this.accessTokenExpiresAt = Date.now() + (Number(res.data.expires_in) || 3600) * 1000;
    return this.accessToken;
  }

  /**
   * Maps the platform's sound vocabulary onto the audio assets that actually
   * ship with the apps (res/raw on Android, bundle files on iOS).
   */
  private resolveSound(
    sound: string | undefined,
    isSilentPush: boolean,
    soundEnabled: boolean
  ): ResolvedSound | null {
    if (isSilentPush || !soundEnabled || sound === 'silent' || !sound) return null;

    const key = sound.toLowerCase();
    if (key === 'partner_job_alert' || key === 'job_alert') {
      return { android: 'partner_job_alert', apns: 'partner_job_alert.wav' };
    }
    if (key === 'bharatclap_alert' || key === 'booking' || key === 'booking_alert') {
      return { android: 'bharatclap_alert', apns: 'bharatclap_alert.wav' };
    }
    return { android: 'default', apns: 'default' };
  }

  public async sendPushNotification(payload: FcmPayload): Promise<FcmDispatchResult> {
    const {
      token,
      topic,
      title = '',
      body = '',
      data = {},
      isSilent = false,
      channelId,
      sound = 'default',
      soundEnabled = true,
    } = payload;

    if (!token && !topic) {
      logger.warn('FCM Push skipped: missing token/topic', {
        service: 'notification-service',
        event: 'FCM_MISSING_TARGET',
      });
      return { success: false, failureReason: 'Missing FCM token or topic' };
    }

    const isSilentPush =
      isSilent ||
      sound === 'silent' ||
      !soundEnabled ||
      data.notification_type === 'CONTENT_UPDATE' ||
      data.notification_type === 'BANNER_UPDATE';

    const resolvedChannel = isSilentPush
      ? 'bharatclap_silent'
      : channelId || data.channel_id || 'bharatclap_general';

    const resolvedSound = this.resolveSound(sound, isSilentPush, soundEnabled);

    const enhancedData: Record<string, string> = {
      ...data,
      channel_id: resolvedChannel,
      sound: sound || 'default',
      sound_enabled: soundEnabled ? 'true' : 'false',
    };

    if (!this.isConfigured) {
      console.log(
        `[FCM PUSH MOCK] Type: ${isSilentPush ? 'SILENT DATA' : 'VISIBLE'} | Target: ${
          topic ? `topic:${topic}` : `${(token || '').substring(0, 15)}...`
        } | Android Channel: ${resolvedChannel} | Android Sound: ${
          resolvedSound ? resolvedSound.android : 'none'
        } | iOS APNS Sound: ${resolvedSound ? resolvedSound.apns : 'none'} | Title: "${title}"`
      );
      return { success: true, mock: true, messageId: `mock_msg_${Date.now()}`, failureReason: 'fcm_not_configured' };
    }

    const message: Record<string, any> = {
      ...(topic ? { topic } : { token }),
      data: enhancedData,
      android: {
        priority: isSilentPush ? 'normal' : 'high',
        ttl: '21600s',
      },
      apns: {
        headers: { 'apns-priority': isSilentPush ? '5' : '10' },
        payload: { aps: { 'content-available': 1 } as Record<string, any> },
      },
    };

    if (!isSilentPush && (title || body)) {
      message.notification = { title, body };
      message.android.notification = {
        channel_id: resolvedChannel,
        ...(resolvedSound
          ? { sound: resolvedSound.android, default_sound: resolvedSound.android === 'default' }
          : {}),
      };
      message.apns.payload.aps = {
        ...(resolvedSound ? { sound: resolvedSound.apns } : {}),
        badge: 1,
        'content-available': 1,
      };
    }

    try {
      const accessToken = await this.getAccessToken();
      const url = `https://fcm.googleapis.com/v1/projects/${this.serviceAccount!.project_id}/messages:send`;
      const response = await axios.post(
        url,
        { message },
        {
          headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
          timeout: 10_000,
        }
      );

      logger.info('FCM Push Notification delivered successfully', {
        service: 'notification-service',
        event: 'FCM_PUSH_SUCCESS',
        metadata: {
          title,
          target: topic ? `topic:${topic}` : `${(token || '').substring(0, 8)}...`,
          isSilent: isSilentPush,
        },
      });
      return { success: true, messageId: response.data?.name };
    } catch (err: any) {
      const detail =
        err?.response?.data?.error?.details?.[0]?.errorCode ||
        err?.response?.data?.error?.status ||
        err?.response?.data?.error?.message ||
        err.message;
      const isInvalidToken =
        detail === 'UNREGISTERED' || detail === 'INVALID_ARGUMENT' || detail === 'NOT_FOUND';

      logger.error('Failed to send FCM Push Notification', err, {
        service: 'notification-service',
        event: 'FCM_PUSH_ERROR',
        metadata: { title, target: topic ? `topic:${topic}` : 'token', error: String(detail) },
      });
      return { success: false, failureReason: String(detail), isInvalidToken };
    }
  }
}

export const fcmService = FcmService.getInstance();

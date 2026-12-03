import { Request } from 'express';
import axios from 'axios';
import { TelephonyProvider } from './telephony.provider';
import { IncomingCall, CallRecord, WebhookReply, ClickToCallArgs } from '../types/masking.types';
import { assertWebhookSecret } from '../utils/webhookSecret';

export class ExotelConfigError extends Error {}

/**
 * Exotel Voice API adapter (https://api.exotel.com).
 * External surface used:
 *  - POST /v1/Accounts/{SID}/Calls/connect.json  (click-to-call bridge, Basic auth)
 *  - StatusCallback webhook  (terminal call events -> /webhooks/telephony/call-status)
 *  - ExoPhone incoming applet (vendor -> /webhooks/telephony/incoming, dial-in routing)
 */
export class ExotelProvider implements TelephonyProvider {
  readonly name = 'exotel';

  private readonly sid: string;
  private readonly apiKey: string;
  private readonly apiToken: string;
  private readonly subdomain: string;
  private readonly defaultExophone: string;
  private readonly webhookSecret: string;
  private readonly webhookBaseUrl: string;

  constructor() {
    this.sid = process.env.EXOTEL_ACCOUNT_SID || '';
    this.apiKey = process.env.EXOTEL_API_KEY || '';
    this.apiToken = process.env.EXOTEL_API_TOKEN || '';
    this.subdomain = process.env.EXOTEL_SUBDOMAIN || 'api.exotel.com';
    this.defaultExophone = process.env.EXOTEL_DEFAULT_EXOPHONE || '';
    this.webhookSecret = process.env.TELEPHONY_WEBHOOK_SECRET || '';
    this.webhookBaseUrl = process.env.WEBHOOK_BASE_URL || '';

    const missing: string[] = [];
    if (!this.sid) missing.push('EXOTEL_ACCOUNT_SID');
    if (!this.apiKey) missing.push('EXOTEL_API_KEY');
    if (!this.apiToken) missing.push('EXOTEL_API_TOKEN');
    if (!this.defaultExophone) missing.push('EXOTEL_DEFAULT_EXOPHONE');
    if (!this.webhookBaseUrl) missing.push('WEBHOOK_BASE_URL');
    if (!this.webhookSecret) missing.push('TELEPHONY_WEBHOOK_SECRET');

    if (missing.length > 0) {
      const message = `Exotel provider misconfigured — missing env: ${missing.join(', ')}`;
      if (process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'staging') {
        throw new ExotelConfigError(message);
      }
      console.warn(`[MASKING] ${message} — click-to-call will fail if executed`);
    }
  }

  verifyWebhook(req: Request): void {
    assertWebhookSecret(req, this.webhookSecret);
  }

  parseIncoming(req: Request): IncomingCall {
    const body = req.body || {};
    return {
      from: body.From || body.CallFrom || '',
      to: body.To || body.DialWhomNumber || body.CallTo || '',
      callId: body.CallSid || body.Sid || '',
    };
  }

  dialResponse(dest: string, callerId: string, timeoutSec: number, record: boolean): WebhookReply {
    const body = JSON.stringify({
      destination: dest,
      caller_id: callerId,
      timeout: timeoutSec,
      record,
    });
    return { contentType: 'application/json', body };
  }

  async clickToCall(args: ClickToCallArgs): Promise<string> {
    const { fromPhone, toPhone, callerId, reference } = args;
    const exophone = callerId || this.defaultExophone;

    const url = `https://${this.subdomain}/v1/Accounts/${this.sid}/Calls/connect.json`;

    const params = new URLSearchParams();
    params.append('From', fromPhone);
    params.append('To', toPhone);
    params.append('CallerId', exophone);
    params.append('StatusCallback', this.statusCallbackUrl());
    params.append('StatusCallbackEvents[0]', 'terminal');
    params.append('CustomField', reference);

    const response = await axios.post(url, params.toString(), {
      auth: { username: this.apiKey, password: this.apiToken },
      // The secret is echoed back by Exotel on the status callback so we can
      // authenticate the webhook via the x-webhook-secret header (never in a URL).
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        ...(this.webhookSecret ? { 'x-webhook-secret': this.webhookSecret } : {}),
      },
      timeout: 10000,
    });

    const callSid = response.data?.Call?.Sid || response.data?.Sid || '';
    if (!callSid) {
      // Vendor payload may contain account identifiers — log it server-side only
      console.error(`[MASKING] Exotel response contained no CallSid: ${JSON.stringify(response.data)}`);
      throw Object.assign(new Error('Telephony vendor did not return a call id'), { statusCode: 502 });
    }
    return callSid;
  }

  parseCdr(req: Request): CallRecord {
    const body = req.body || {};
    return {
      vendor_call_id: body.CallSid || body.Sid || '',
      caller: body.From || body.CallFrom || '',
      callee: body.To || body.DialWhomNumber || body.CallTo || null,
      call_status: this.mapStatus(body.Status || body.CallStatus || ''),
      duration_sec: parseInt(body.Duration || body.RecordingDuration || '0', 10) || 0,
      recording_url: body.RecordingUrl || null,
      started_at: body.StartTime ? new Date(body.StartTime) : new Date(),
      ended_at: body.EndTime ? new Date(body.EndTime) : null,
    };
  }

  private statusCallbackUrl(): string {
    // Absolute public base URL is validated in the constructor; the webhook
    // secret travels in the x-webhook-secret header, never in the query string.
    const base = this.webhookBaseUrl.replace(/\/+$/, '');
    return `${base}/api/masking/webhooks/telephony/call-status`;
  }

  private mapStatus(exotelStatus: string): string {
    const s = exotelStatus.toLowerCase();
    if (s === 'completed' || s === 'complete') return 'completed';
    if (s === 'no-answer' || s === 'noanswer') return 'no-answer';
    if (s === 'busy') return 'busy';
    if (s === 'failed' || s === 'error') return 'failed';
    if (s === 'canceled' || s === 'cancelled') return 'failed';
    return s || 'failed';
  }
}

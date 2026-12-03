import { Request } from 'express';
import crypto from 'crypto';
import { TelephonyProvider } from './telephony.provider';
import { IncomingCall, CallRecord, WebhookReply, ClickToCallArgs } from '../types/masking.types';
import { maskPhone } from '../utils/masking.validators';
import { assertWebhookSecret } from '../utils/webhookSecret';

export class MockProvider implements TelephonyProvider {
  readonly name = 'mock';
  public lastClickToCall: ClickToCallArgs | null = null;
  public calls: ClickToCallArgs[] = [];

  verifyWebhook(req: Request): void {
    // Same fail-closed rule as real providers: if a secret is configured it
    // must match; in production an unset secret rejects instead of failing open.
    assertWebhookSecret(req, process.env.TELEPHONY_WEBHOOK_SECRET || '');
  }

  parseIncoming(req: Request): IncomingCall {
    const body = req.body || {};
    return {
      from: body.From || body.from || '',
      to: body.To || body.to || '',
      callId: body.CallSid || body.callId || `mock_${Date.now()}`,
    };
  }

  dialResponse(dest: string, callerId: string, timeoutSec: number, record: boolean): WebhookReply {
    return {
      contentType: 'application/json',
      body: JSON.stringify({ destination: dest, caller_id: callerId, timeout: timeoutSec, record }),
    };
  }

  async clickToCall(args: ClickToCallArgs): Promise<string> {
    this.lastClickToCall = args;
    this.calls.push(args);
    const callId = `mock_call_${crypto.randomUUID().slice(0, 8)}`;
    console.log(`[MOCK-TELEPHONY] Click-to-call: ${maskPhone(args.fromPhone)} -> ${maskPhone(args.toPhone)} (CallId: ${callId})`);
    return callId;
  }

  parseCdr(req: Request): CallRecord {
    const body = req.body || {};
    return {
      vendor_call_id: body.CallSid || body.vendor_call_id || `mock_cdr_${Date.now()}`,
      caller: body.caller || body.From || '',
      callee: body.callee || body.To || null,
      call_status: body.call_status || body.Status || 'completed',
      duration_sec: parseInt(body.duration_sec || body.Duration || '0', 10) || 0,
      recording_url: body.recording_url || null,
      started_at: body.started_at ? new Date(body.started_at) : new Date(),
      ended_at: body.ended_at ? new Date(body.ended_at) : null,
    };
  }
}

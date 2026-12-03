import { Request } from 'express';
import { IncomingCall, CallRecord, WebhookReply, ClickToCallArgs, VirtualNumber } from '../types/masking.types';

/**
 * Vendor boundary: everything telephony-specific lives behind this interface.
 * Swapping Exotel for Twilio/Plivo/RouteMobile means adding one adapter class
 * and selecting it via TELEPHONY_PROVIDER — no service/controller changes.
 */
export interface TelephonyProvider {
  readonly name: string;
  verifyWebhook(req: Request): void;
  parseIncoming(req: Request): IncomingCall;
  dialResponse(dest: string, callerId: string, timeoutSec: number, record: boolean): WebhookReply;
  clickToCall(args: ClickToCallArgs): Promise<string>;
  parseCdr(req: Request): CallRecord;
  syncNumbers?(): Promise<VirtualNumber[]>;
}

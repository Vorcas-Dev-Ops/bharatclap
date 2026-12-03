import { Request } from 'express';
import { IncomingCall, CallRecord, WebhookReply, ClickToCallArgs, VirtualNumber } from '../masking.types';

export interface TelephonyProvider {
  readonly name: string;
  verifyWebhook(req: Request): void;
  parseIncoming(req: Request): IncomingCall;
  dialResponse(dest: string, callerId: string, timeoutSec: number, record: boolean): WebhookReply;
  clickToCall(args: ClickToCallArgs): Promise<string>;
  parseCdr(req: Request): CallRecord;
  syncNumbers?(): Promise<VirtualNumber[]>;
}


export interface CallSession {
  id: string;
  booking_id: string;
  virtual_number_id: string | null;
  customer_phone: string;
  provider_phone: string;
  status: SessionStatus;
  record_calls: boolean;
  blocked: boolean;
  valid_from: Date;
  valid_until: Date;
  closed_at: Date | null;
  booking_version: number;
  created_at: Date;
}

export type SessionStatus = 'pending' | 'active' | 'grace' | 'closed' | 'cancelled';

export interface VirtualNumber {
  id: string;
  number: string;
  status: 'active' | 'retired' | 'quarantined';
  telephony_vendor: string;
  vendor_ref: string | null;
  released_at?: Date | null;
  created_at: Date;
}

export interface CallLog {
  id: string;
  session_id: string | null;
  vendor_call_id: string;
  caller: string;
  callee: string | null;
  direction: 'dial_in' | 'click_to_call';
  call_status: string;
  duration_sec: number;
  recording_url: string | null;
  started_at: Date;
  ended_at: Date | null;
  raw_payload: any;
}

export interface IncomingCall {
  from: string;
  to: string;
  callId: string;
}

export interface CallRecord {
  vendor_call_id: string;
  caller: string;
  callee: string | null;
  call_status: string;
  duration_sec: number;
  recording_url: string | null;
  started_at: Date;
  ended_at: Date | null;
}

export interface Route {
  session_id: string;
  dest_phone: string;
  record_calls: boolean;
  valid_until: Date | string;
}

/**
 * Short-TTL guard mirrored in Redis so dial-in route cache hits still enforce
 * blocked / expired / closed state (the route entry itself can live longer).
 */
export interface SessionGuard {
  blocked: boolean;
  status: SessionStatus;
  validUntil: string;
}

export interface WebhookReply {
  contentType: string;
  body: string;
}

export interface ClickToCallArgs {
  fromPhone: string;
  toPhone: string;
  callerId: string;
  reference: string;
}


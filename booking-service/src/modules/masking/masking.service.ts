import * as repo from './masking.repository';
import * as cache from './masking.cache';
import { TelephonyProvider } from './providers/telephony.provider';
import { ExotelProvider } from './providers/exotel.provider';
import { MockProvider } from './providers/mock.provider';
import { normalizeE164, maskPhone } from './masking.validators';
import { IncomingCall, WebhookReply, SessionGuard } from './masking.types';
import axios from 'axios';
import { getInternalServiceKey, withTransaction } from '@bharatclap/shared';
import { getDb } from '../../config/db';

const GRACE_HOURS = parseInt(process.env.MASKING_GRACE_HOURS || '48', 10);
const C2C_LIMIT = parseInt(process.env.MASKING_C2C_LIMIT_PER_HOUR || '6', 10);
const DIAL_TIMEOUT = parseInt(process.env.MASKING_DIAL_TIMEOUT_SEC || '30', 10);
const LOG_RETENTION_DAYS = parseInt(process.env.MASKING_LOG_RETENTION_DAYS || '180', 10);
const RAW_PAYLOAD_RETENTION_DAYS = parseInt(process.env.MASKING_RAW_PAYLOAD_RETENTION_DAYS || '30', 10);

let providerInstance: TelephonyProvider | null = null;

export function getProvider(): TelephonyProvider {
  if (!providerInstance) {
    const name = (process.env.TELEPHONY_PROVIDER || 'mock').toLowerCase();
    const isProduction = process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'staging';
    if (name === 'exotel') {
      // ExotelProvider throws ExotelConfigError in production when creds or
      // WEBHOOK_BASE_URL / TELEPHONY_WEBHOOK_SECRET are incomplete
      providerInstance = new ExotelProvider();
    } else if (name === 'mock') {
      if (isProduction) {
        throw new Error('TELEPHONY_PROVIDER=mock is not allowed in production. Configure a real telephony provider.');
      }
      providerInstance = new MockProvider();
    } else {
      throw new Error(`Unknown TELEPHONY_PROVIDER '${name}'`);
    }
    console.log(`[MASKING-SERVICE] Initialized telephony provider: ${providerInstance.name}`);
  }
  return providerInstance;
}

export function setProvider(p: TelephonyProvider | null): void {
  providerInstance = p;
}

// ─── Open Session ───────────────────────────────────────────────────────────

export async function openSession(bookingId: string, bookingVersion?: number): Promise<{ session: any; created: boolean }> {
  // Canonicalize first: display codes (BK...) are valid input but session rows
  // store booking_id as uuid, so every subsequent lookup must use the uuid.
  const canonicalId = await repo.resolveCanonicalBookingId(bookingId);
  if (!canonicalId) {
    throw Object.assign(new Error('Booking not found'), { statusCode: 404 });
  }

  // Idempotency: if a live session already exists for this booking, return it
  const existing = await repo.findLiveSessionByBooking(canonicalId);
  if (existing) {
    return { session: existing, created: false };
  }

  const booking = await repo.getBookingForMasking(canonicalId);
  if (!booking) {
    throw Object.assign(new Error('Booking not found'), { statusCode: 404 });
  }
  if (!booking.provider_id) {
    throw Object.assign(new Error('Booking has no assigned provider'), { statusCode: 409 });
  }

  const customerPhone = await repo.getUserPhone(booking.user_id);
  const providerPhone = await repo.getProviderPhone(booking.provider_id);

  if (!customerPhone) {
    throw Object.assign(new Error('Customer has no registered phone'), { statusCode: 409 });
  }
  if (!providerPhone) {
    throw Object.assign(new Error('Provider has no registered phone'), { statusCode: 409 });
  }

  const custNorm = normalizeE164(customerPhone);
  const provNorm = normalizeE164(providerPhone);

  if (!custNorm) {
    throw Object.assign(new Error('Invalid customer phone'), { statusCode: 409 });
  }
  if (!provNorm) {
    throw Object.assign(new Error('Invalid provider phone'), { statusCode: 409 });
  }
  if (custNorm === provNorm) {
    throw Object.assign(new Error('Customer and provider cannot share the same phone'), { statusCode: 409 });
  }

  const now = new Date();
  const endTime = booking.scheduled_end ? new Date(booking.scheduled_end) : new Date(now.getTime() + 4 * 60 * 60 * 1000);
  const validUntil = new Date(endTime.getTime() + GRACE_HOURS * 60 * 60 * 1000);

  // Phase B: allocate a virtual number from the pool inside the SAME transaction
  // as the insert (the FOR UPDATE SKIP LOCKED row lock only lives as long as the
  // transaction). No pool rows -> virtual_number_id stays NULL (click-to-call only).
  let session: any;
  try {
    session = await withTransaction(getDb(), async (client) => {
      const vn = await repo.allocateVirtualNumber(custNorm, provNorm, client);
      return repo.insertSessionInTx(client, {
        bookingId: canonicalId,
        virtualNumberId: vn ? vn.id : null,
        customerPhone: custNorm,
        providerPhone: provNorm,
        status: 'active',
        validFrom: now,
        validUntil,
        bookingVersion: bookingVersion ?? 0,
      });
    });
  } catch (err: any) {
    // TOCTOU: a concurrent open won the uq_session_booking_live race — return
    // the winner's session instead of surfacing the raw constraint error
    if (err?.code === '23505') {
      const winner = await repo.findLiveSessionByBooking(canonicalId);
      if (winner) {
        return { session: winner, created: false };
      }
    }
    if (err?.code === '22P02' || err?.code === '23503' || err?.code === '23514') {
      console.error(`[MASKING] openSession data integrity error: ${err.message}`);
      throw Object.assign(new Error('Unable to open call session for this booking'), { statusCode: 400 });
    }
    throw err;
  }

  // If virtual number was allocated, cache routes for incoming dial-in
  if (session.virtual_number_id) {
    const liveSession = await repo.findLiveSessionByBooking(canonicalId);
    const vnNumber = (liveSession as any)?.virtual_number;
    if (vnNumber) {
      const ttlSec = cache.routeTtlSec(validUntil, now.getTime());
      await cache.setCachedRoute(vnNumber, custNorm, { session_id: session.id, dest_phone: provNorm, record_calls: session.record_calls, valid_until: validUntil }, ttlSec);
      await cache.setCachedRoute(vnNumber, provNorm, { session_id: session.id, dest_phone: custNorm, record_calls: session.record_calls, valid_until: validUntil }, ttlSec);
      await cache.setSessionGuard(session.id, { blocked: session.blocked, status: session.status, validUntil: validUntil.toISOString() });
    }
  }

  console.log(`[MASKING] Session opened: ${session.id} for booking ${canonicalId} (${maskPhone(custNorm)} <-> ${maskPhone(provNorm)})`);
  return { session, created: true };
}

async function invalidateSessionRoutes(session: any): Promise<void> {
  const vnNumber = session?.virtual_number;
  if (vnNumber) {
    await cache.deleteCachedRoute(vnNumber, session.customer_phone);
    await cache.deleteCachedRoute(vnNumber, session.provider_phone);
  }
  if (session?.id) {
    await cache.deleteSessionGuard(session.id);
  }
}

// ─── Cancel Session ─────────────────────────────────────────────────────────

export async function cancelSession(bookingId: string): Promise<number> {
  const canonicalId = await repo.resolveCanonicalBookingId(bookingId);
  if (!canonicalId) return 0;
  const session = await repo.findLiveSessionByBooking(canonicalId);
  const count = await repo.cancelSessionsByBooking(canonicalId);
  if (session) {
    await invalidateSessionRoutes(session);
    if (session.virtual_number_id) {
      await repo.releaseVirtualNumber(session.virtual_number_id);
    }
  }
  if (count > 0) {
    console.log(`[MASKING] Cancelled ${count} session(s) for booking ${canonicalId}`);
  }
  return count;
}

/**
 * Party check derived from the booking relationship. A mismatch, an unknown
 * booking id, or a booking without the caller as customer/provider all get the
 * same generic 403.
 */
async function assertBookingParty(bookingId: string, userId: string): Promise<void> {
  const canonicalId = await repo.resolveCanonicalBookingId(bookingId);
  const parties = canonicalId ? await repo.getBookingParties(canonicalId) : null;
  const isParty = !!parties && (
    String(parties.user_id) === String(userId) ||
    (parties.provider_id != null && String(parties.provider_id) === String(userId))
  );
  if (!isParty) {
    throw Object.assign(new Error('Not authorized for this booking'), { statusCode: 403 });
  }
}

// ─── Get Masking Info (App) ─────────────────────────────────────────────────

export async function getMaskingInfo(bookingId: string, userId: string) {
  // Authorization is derived from the booking row itself (user_id/provider_id),
  // never from phone-number equality, and unavailable responses are identical
  // so the endpoint cannot disclose a booking's state to strangers.
  await assertBookingParty(bookingId, userId);

  const canonicalId = await repo.resolveCanonicalBookingId(bookingId);
  const session = canonicalId ? await repo.findLiveSessionByBooking(canonicalId) : null;
  if (!session) {
    return { available: false };
  }

  const now = new Date();
  if (session.blocked || now > session.valid_until || (session.status !== 'active' && session.status !== 'grace')) {
    return { available: false };
  }

  const virtualNumber = (session as any).virtual_number || process.env.EXOTEL_DEFAULT_EXOPHONE || null;

  return {
    available: true,
    sessionId: session.id,
    status: session.status,
    virtualNumber,
    validUntil: session.valid_until,
  };
}

// ─── Click to Call (App) ────────────────────────────────────────────────────

export async function clickToCall(bookingId: string, userId: string): Promise<{ status: string; callId: string }> {
  await assertBookingParty(bookingId, userId);

  const canonicalId = await repo.resolveCanonicalBookingId(bookingId);
  const session = canonicalId ? await repo.findLiveSessionByBooking(canonicalId) : null;
  if (!session) {
    throw Object.assign(new Error('No active call session found for this booking'), { statusCode: 404 });
  }

  const userPhone = await repo.getUserPhone(userId);
  if (!userPhone) {
    throw Object.assign(new Error('Authenticated user has no phone number on record'), { statusCode: 400 });
  }

  const normUserPhone = normalizeE164(userPhone);
  let otherPhone: string;

  if (normUserPhone === session.customer_phone) {
    otherPhone = session.provider_phone;
  } else if (normUserPhone === session.provider_phone) {
    otherPhone = session.customer_phone;
  } else {
    throw Object.assign(new Error('Not authorized for this booking'), { statusCode: 403 });
  }

  if (session.blocked) {
    throw Object.assign(new Error('This call session has been blocked by support'), { statusCode: 403 });
  }
  if (session.status !== 'active' && session.status !== 'grace') {
    throw Object.assign(new Error(`Call session is ${session.status}, calls not permitted`), { statusCode: 400 });
  }
  if (new Date() > session.valid_until) {
    throw Object.assign(new Error('This call session has expired'), { statusCode: 400 });
  }

  // Rate limiting: max C2C attempts per session per user per hour
  const { allowed, current } = await cache.checkAndIncrementC2CRateLimit(session.id, userId, C2C_LIMIT);
  if (!allowed) {
    throw Object.assign(new Error('Call rate limit exceeded. Please try again later.'), { statusCode: 429 });
  }

  const provider = getProvider();
  const callerId = (session as any).virtual_number || process.env.EXOTEL_DEFAULT_EXOPHONE || '';

  let vendorCallId: string;
  try {
    vendorCallId = await provider.clickToCall({
      fromPhone: normUserPhone,
      toPhone: otherPhone,
      callerId,
      reference: session.id,
    });
  } catch (err: any) {
    // Vendor failure must not consume the caller's quota slot
    await cache.decrementC2CRateLimit(session.id, userId);
    console.error(`[MASKING] Provider click-to-call failed (session ${session.id}): ${err.message}`);
    throw Object.assign(new Error('Call could not be initiated. Please try again.'), { statusCode: 502, cause: err });
  }

  // Log initiated call
  await repo.upsertCallLog({
    sessionId: session.id,
    vendorCallId,
    caller: normUserPhone,
    callee: otherPhone,
    direction: 'click_to_call',
    callStatus: 'initiated',
    durationSec: 0,
    recordingUrl: null,
    startedAt: new Date(),
    endedAt: null,
    rawPayload: null,
  });

  console.log(`[MASKING] Click-to-call initiated: session=${session.id} caller=${maskPhone(normUserPhone)} -> callee=${maskPhone(otherPhone)} vendorCallId=${vendorCallId}`);
  return { status: 'calling', callId: vendorCallId };
}

// ─── Incoming Call Webhook (Dial-In - Phase B) ──────────────────────────────

const REDACTED_KEYS = new Set([
  'from', 'to', 'caller', 'callee', 'phone', 'phonenumber', 'mobile',
  'number', 'dialwhomnumber', 'callfrom', 'callto', 'customerphone', 'providerphone',
]);

/** Vendor webhook bodies contain both numbers in clear — keep only non-PII fields */
function sanitizeRawPayload(payload: any): any {
  if (!payload || typeof payload !== 'object') return null;
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (REDACTED_KEYS.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  return out;
}

async function refreshSessionGuard(sessionId: string): Promise<SessionGuard | null> {
  const session = await repo.findSessionById(sessionId);
  if (!session) return null;
  const guard: SessionGuard = {
    blocked: session.blocked,
    status: session.status,
    validUntil: session.valid_until instanceof Date ? session.valid_until.toISOString() : String(session.valid_until),
  };
  await cache.setSessionGuard(sessionId, guard, 30);
  return guard;
}

/**
 * Route caching is an acceleration layer only: blocked / expired / closed
 * enforcement comes from a short-lived session guard mirror, refreshed from
 * the DB when it goes cold, so an admin block takes effect within seconds.
 */
async function resolveDialRoute(vnNorm: string, callerNorm: string) {
  let route = await cache.getCachedRoute(vnNorm, callerNorm);

  if (route) {
    let guard = await cache.getSessionGuard(route.session_id);
    if (!guard) {
      guard = await refreshSessionGuard(route.session_id);
    }
    const stillValid = !!guard
      && !guard.blocked
      && (guard.status === 'active' || guard.status === 'grace')
      && new Date(guard.validUntil).getTime() > Date.now();
    if (!stillValid) {
      await cache.deleteCachedRoute(vnNorm, callerNorm);
      route = null;
    }
    return route;
  }

  route = await repo.dbLookupRoute(vnNorm, callerNorm);
  if (route) {
    await cache.setCachedRoute(vnNorm, callerNorm, route, cache.routeTtlSec(route.valid_until));
    await refreshSessionGuard(route.session_id);
  }
  return route;
}

export async function handleIncomingCall(req: any): Promise<WebhookReply> {
  const provider = getProvider();
  provider.verifyWebhook(req);

  const incoming = provider.parseIncoming(req);
  const callerNorm = normalizeE164(incoming.from);
  const vnNorm = normalizeE164(incoming.to);

  if (!callerNorm || !vnNorm) {
    // Reject malformed/unbounded numbers instead of storing the raw value
    throw Object.assign(new Error('Invalid caller/callee number in dial-in webhook'), { statusCode: 400 });
  }

  const route = await resolveDialRoute(vnNorm, callerNorm);

  if (!route) {
    console.warn(`[MASKING] Dial-in rejected: caller ${maskPhone(callerNorm)} on VN ${maskPhone(vnNorm)} not matched`);
    await repo.upsertCallLog({
      sessionId: null,
      vendorCallId: incoming.callId,
      caller: callerNorm,
      callee: null,
      direction: 'dial_in',
      callStatus: 'rejected',
      durationSec: 0,
      recordingUrl: null,
      startedAt: new Date(),
      endedAt: new Date(),
      rawPayload: sanitizeRawPayload(req.body),
    });
    return provider.dialResponse('', vnNorm, 0, false);
  }

  // Dial destination party
  return provider.dialResponse(route.dest_phone, vnNorm, DIAL_TIMEOUT, route.record_calls);
}

// ─── Call Status Webhook (CDR) ──────────────────────────────────────────────

export async function handleCallStatus(req: any): Promise<void> {
  const provider = getProvider();
  provider.verifyWebhook(req);

  const cdr = provider.parseCdr(req);
  if (!cdr.vendor_call_id) {
    console.warn('[MASKING] Call status webhook missing vendor_call_id');
    return;
  }

  const sessionId = req.body?.CustomField || req.body?.custom_field || null;

  const callerNorm = normalizeE164(cdr.caller);
  if (!callerNorm) {
    throw Object.assign(new Error('Invalid caller number in call status webhook'), { statusCode: 400 });
  }
  const calleeNorm = cdr.callee ? normalizeE164(cdr.callee) : null;
  if (cdr.callee && !calleeNorm) {
    throw Object.assign(new Error('Invalid callee number in call status webhook'), { statusCode: 400 });
  }

  await repo.upsertCallLog({
    sessionId,
    vendorCallId: cdr.vendor_call_id,
    caller: callerNorm,
    callee: calleeNorm,
    direction: 'click_to_call',
    callStatus: cdr.call_status,
    durationSec: cdr.duration_sec,
    recordingUrl: cdr.recording_url,
    startedAt: cdr.started_at,
    endedAt: cdr.ended_at,
    rawPayload: sanitizeRawPayload(req.body),
  });

  // Fresh CDR means the session state may have moved — drop stale guards
  if (sessionId) {
    await cache.deleteSessionGuard(sessionId);
  }

  console.log(`[MASKING] Call status recorded: callId=${cdr.vendor_call_id} status=${cdr.call_status} duration=${cdr.duration_sec}s`);

  // Asynchronous missed-call push notification
  if (cdr.call_status === 'no-answer' || cdr.call_status === 'busy') {
    sendMissedCallNotification(sessionId, cdr).catch((e) =>
      console.error(`[MASKING] Missed call notification failure: ${e.message}`)
    );
  }
}

// ─── Support Actions ────────────────────────────────────────────────────────

export async function setSessionBlocked(sessionId: string, blocked: boolean): Promise<void> {
  await repo.blockSession(sessionId, blocked);
  // Invalidate the acceleration layer immediately so the block takes effect
  const session = await repo.findSessionById(sessionId);
  if (session) {
    await invalidateSessionRoutes(session);
  }
  console.log(`[MASKING] Session ${sessionId} blocked state set to ${blocked}`);
}

/** Close a session (scheduler path): status update + full cache invalidation */
export async function closeSession(session: any, status: 'closed' | 'cancelled'): Promise<void> {
  await repo.updateSessionStatus(session.id, status, new Date());
  await invalidateSessionRoutes(session);
  // Release the number back to the pool with a cooling stamp so it cannot
  // immediately bridge an unrelated future session (guide s6.4 / s9 isolation)
  if (session.virtual_number_id) {
    await repo.releaseVirtualNumber(session.virtual_number_id);
  }
}

// ─── Internal Notification ──────────────────────────────────────────────────

async function sendMissedCallNotification(sessionId: string | null, cdr: any): Promise<void> {
  if (!sessionId) return;
  const session = await repo.findSessionById(sessionId);
  if (!session) return;

  const NOTIF_URL = process.env.NOTIFICATION_SERVICE_URL || 'http://127.0.0.1:5006';
  const normCaller = normalizeE164(cdr.caller);
  const callerRole = normCaller === session.customer_phone ? 'customer' : 'partner';
  const calleeRole = callerRole === 'customer' ? 'partner' : 'customer';

  try {
    await axios.post(
      `${NOTIF_URL}/api/notifications/internal/send`,
      {
        type: 'missed_call',
        metadata: {
          session_id: session.id,
          booking_id: session.booking_id,
          missed_by: calleeRole,
          title: 'Missed Call',
          message: `You missed a call from your ${callerRole} regarding booking.`,
        },
      },
      {
        headers: { 'x-internal-service-key': getInternalServiceKey() },
        timeout: 4000,
      }
    );
  } catch (err: any) {
    console.warn(`[MASKING] Missed call notification dispatch warning: ${err.message}`);
  }
}


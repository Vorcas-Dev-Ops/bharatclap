import { getDb } from '../../config/db';
import { CallSession, CallLog, SessionStatus, VirtualNumber, Route } from './masking.types';

// Cooling window before a released virtual number can be re-allocated, so a
// number tied to a past session can never bridge unrelated users (guide s9).
const NUMBER_COOLING_MINUTES = parseInt(process.env.MASKING_NUMBER_COOLING_MINUTES || '30', 10);

// ─── Sessions ───────────────────────────────────────────────────────────────

/**
 * Resolve any supported booking identifier (uuid, display code BK..., or
 * legacy mongo id) to the canonical uuid. All session lookups cast booking_id
 * to uuid, so callers must canonicalize first or Postgres rejects the input.
 */
export async function resolveCanonicalBookingId(bookingId: string): Promise<string | null> {
  const db = getDb();
  const { rows } = await db.query(
    `SELECT id::text as id FROM booking.bookings
     WHERE (id = public.try_uuid($1) OR booking_id = $1 OR legacy_mongo_id = $1) AND deleted_at IS NULL
     LIMIT 1`,
    [bookingId]
  );
  return rows[0]?.id || null;
}

export async function findLiveSessionByBooking(bookingId: string): Promise<CallSession | null> {
  const db = getDb();
  const { rows } = await db.query(
    `SELECT cs.*, vn.number as virtual_number
     FROM masking.call_sessions cs
     LEFT JOIN masking.virtual_numbers vn ON vn.id = cs.virtual_number_id
     WHERE cs.booking_id = $1 AND cs.status IN ('pending','active','grace')
     LIMIT 1`,
    [bookingId]
  );
  return rows[0] || null;
}

export async function findSessionById(sessionId: string): Promise<CallSession | null> {
  const db = getDb();
  const { rows } = await db.query(
    `SELECT * FROM masking.call_sessions WHERE id = $1`,
    [sessionId]
  );
  return rows[0] || null;
}

export async function updateSessionStatus(
  sessionId: string,
  status: SessionStatus,
  closedAt?: Date
): Promise<void> {
  const db = getDb();
  if (closedAt) {
    await db.query(
      `UPDATE masking.call_sessions SET status = $1, closed_at = $2 WHERE id = $3`,
      [status, closedAt, sessionId]
    );
  } else {
    await db.query(
      `UPDATE masking.call_sessions SET status = $1 WHERE id = $2`,
      [status, sessionId]
    );
  }
}

export async function cancelSessionsByBooking(bookingId: string): Promise<number> {
  const db = getDb();
  const { rowCount } = await db.query(
    `UPDATE masking.call_sessions
     SET status = 'cancelled', closed_at = now()
     WHERE booking_id = $1 AND status IN ('pending','active','grace')`,
    [bookingId]
  );
  return rowCount ?? 0;
}

export async function blockSession(sessionId: string, blocked: boolean): Promise<void> {
  const db = getDb();
  await db.query(
    `UPDATE masking.call_sessions SET blocked = $1 WHERE id = $2`,
    [blocked, sessionId]
  );
}

// ─── Scheduler Queries ──────────────────────────────────────────────────────

export async function moveCompletedBookingsToGrace(): Promise<string[]> {
  const db = getDb();
  const { rows } = await db.query(
    `UPDATE masking.call_sessions cs
     SET status = 'grace'
     FROM booking.bookings b
     WHERE cs.booking_id = b.id
       AND cs.status = 'active'
       AND b.status IN ('completed','service_completed')
     RETURNING cs.id`
  );
  return rows.map((r: any) => r.id);
}

/**
 * Terminal booking states must not keep a callable session: cancel any live
 * session whose booking was cancelled/rejected/expired through any path the
 * in-process hooks did not cover. Returns the freed virtual numbers so the
 * scheduler can stamp their cooling period (bulk SQL bypasses the service).
 */
export async function cancelSessionsForTerminalBookings(): Promise<Array<{ id: string; virtual_number_id: string | null }>> {
  const db = getDb();
  const { rows } = await db.query(
    `UPDATE masking.call_sessions cs
     SET status = 'cancelled', closed_at = now()
     FROM booking.bookings b
     WHERE cs.booking_id = b.id
       AND cs.status IN ('pending','active','grace')
       AND b.status IN ('cancelled','rejected','expired','unassigned_timeout','no_availability','payment_failed')
     RETURNING cs.id, cs.virtual_number_id`
  );
  return rows;
}

export async function findExpiredSessions(): Promise<CallSession[]> {
  const db = getDb();
  const { rows } = await db.query(
    `SELECT cs.*, vn.number as virtual_number
     FROM masking.call_sessions cs
     LEFT JOIN masking.virtual_numbers vn ON vn.id = cs.virtual_number_id
     WHERE cs.status IN ('active','grace')
       AND cs.valid_until < now()`
  );
  return rows;
}

// ─── Call Logs ──────────────────────────────────────────────────────────────

export async function upsertCallLog(params: {
  sessionId: string | null;
  vendorCallId: string;
  caller: string;
  callee: string | null;
  direction: 'dial_in' | 'click_to_call';
  callStatus: string;
  durationSec: number;
  recordingUrl: string | null;
  startedAt: Date;
  endedAt: Date | null;
  rawPayload: any;
}): Promise<CallLog> {
  const db = getDb();
  const { rows } = await db.query(
    `INSERT INTO masking.call_logs
       (session_id, vendor_call_id, caller, callee, direction,
        call_status, duration_sec, recording_url, started_at, ended_at, raw_payload)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT (vendor_call_id) DO UPDATE SET
       call_status = EXCLUDED.call_status,
       duration_sec = EXCLUDED.duration_sec,
       recording_url = COALESCE(EXCLUDED.recording_url, masking.call_logs.recording_url),
       ended_at = COALESCE(EXCLUDED.ended_at, masking.call_logs.ended_at),
       raw_payload = EXCLUDED.raw_payload
     RETURNING *`,
    [
      params.sessionId,
      params.vendorCallId,
      params.caller,
      params.callee,
      params.direction,
      params.callStatus,
      params.durationSec,
      params.recordingUrl,
      params.startedAt,
      params.endedAt,
      params.rawPayload ? JSON.stringify(params.rawPayload) : null,
    ]
  );
  return rows[0];
}

// ─── Phone & Booking Lookups ───────────────────────────────────────────────

export async function getUserPhone(userId: string): Promise<string | null> {
  const db = getDb();
  const { rows } = await db.query(
    `SELECT phone FROM auth.users WHERE id = public.try_uuid($1) AND deleted_at IS NULL LIMIT 1`,
    [userId]
  );
  return rows[0]?.phone || null;
}

export async function getProviderPhone(providerId: string): Promise<string | null> {
  const db = getDb();
  // Handles providerId as auth.users.id, provider.providers.id, or provider.providers.user_id
  const { rows } = await db.query(
    `SELECT phone FROM auth.users WHERE id = public.try_uuid($1) AND deleted_at IS NULL
     UNION
     SELECT u.phone FROM provider.providers p
     JOIN auth.users u ON u.id = p.user_id
     WHERE (p.id = public.try_uuid($1) OR p.user_id = public.try_uuid($1)) AND u.deleted_at IS NULL
     LIMIT 1`,
    [providerId]
  );
  return rows[0]?.phone || null;
}

export async function getBookingForMasking(bookingId: string): Promise<{
  id: string;
  booking_id: string;
  user_id: string;
  provider_id: string | null;
  status: string;
  scheduled_start: Date | null;
  scheduled_end: Date | null;
} | null> {
  const db = getDb();
  const { rows } = await db.query(
    `SELECT id, booking_id, user_id, provider_id, status,
            scheduled_at AS scheduled_start, planned_end_time AS scheduled_end
     FROM booking.bookings
     WHERE (id = public.try_uuid($1) OR booking_id = $1) AND deleted_at IS NULL
     LIMIT 1`,
    [bookingId]
  );
  return rows[0] || null;
}

/** Ownership check source: the booking's customer/provider auth user ids */
export async function getBookingParties(bookingUuid: string): Promise<{ user_id: string; provider_id: string | null } | null> {
  const db = getDb();
  const { rows } = await db.query(
    `SELECT user_id::text as user_id, provider_id::text as provider_id
     FROM booking.bookings
     WHERE id = public.try_uuid($1) AND deleted_at IS NULL
     LIMIT 1`,
    [bookingUuid]
  );
  return rows[0] || null;
}

// ─── Admin Queries ──────────────────────────────────────────────────────────

export async function listSessions(limit: number, offset: number) {
  const db = getDb();
  const { rows } = await db.query(
    `SELECT cs.*, vn.number as virtual_number
     FROM masking.call_sessions cs
     LEFT JOIN masking.virtual_numbers vn ON vn.id = cs.virtual_number_id
     ORDER BY cs.created_at DESC LIMIT $1 OFFSET $2`,
    [limit, offset]
  );
  return rows;
}

export async function listCallLogs(sessionId: string) {
  const db = getDb();
  // Explicit columns: raw_payload contains the vendor webhook body with
  // plaintext From/To numbers and must never reach an API response.
  const { rows } = await db.query(
    `SELECT id, session_id, vendor_call_id, caller, callee, direction,
            call_status, duration_sec, recording_url, started_at, ended_at
     FROM masking.call_logs WHERE session_id = $1 ORDER BY started_at DESC`,
    [sessionId]
  );
  return rows;
}

/**
 * Retention purge for call logs (PII minimization). raw_payload is stripped at
 * the configured cutoff; beyond it even normalized numbers are dropped.
 */
export async function purgeCallLogs(oldDays: number, stripPayloadsOlderThanDays: number): Promise<{ purged: number; stripped: number }> {
  const db = getDb();
  const purgeRes = await db.query(
    `DELETE FROM masking.call_logs WHERE started_at < now() - make_interval(days => $1)`,
    [oldDays]
  );
  const stripRes = await db.query(
    `UPDATE masking.call_logs SET raw_payload = NULL
     WHERE raw_payload IS NOT NULL AND started_at < now() - make_interval(days => $1)`,
    [stripPayloadsOlderThanDays]
  );
  return {
    purged: purgeRes.rowCount ?? 0,
    stripped: stripRes.rowCount ?? 0,
  };
}

// ─── Phase B: Number Pool & Route Lookup ────────────────────────────────────

export async function listVirtualNumbers(): Promise<VirtualNumber[]> {
  const db = getDb();
  const { rows } = await db.query(
    `SELECT id, number, status, telephony_vendor, vendor_ref, released_at, created_at
     FROM masking.virtual_numbers ORDER BY created_at`
  );
  return rows;
}

export async function addVirtualNumber(params: {
  number: string;
  telephonyVendor: string;
  vendorRef?: string | null;
}): Promise<VirtualNumber> {
  const db = getDb();
  const { rows } = await db.query(
    `INSERT INTO masking.virtual_numbers (number, telephony_vendor, vendor_ref)
     VALUES ($1, $2, $3)
     ON CONFLICT (number) DO UPDATE SET
       status = 'active',
       telephony_vendor = EXCLUDED.telephony_vendor,
       vendor_ref = COALESCE(EXCLUDED.vendor_ref, masking.virtual_numbers.vendor_ref)
     RETURNING id, number, status, telephony_vendor, vendor_ref, created_at`,
    [params.number, params.telephonyVendor, params.vendorRef ?? null]
  );
  return rows[0];
}

export async function setVirtualNumberStatus(id: string, status: VirtualNumber['status']): Promise<void> {
  const db = getDb();
  await db.query(`UPDATE masking.virtual_numbers SET status = $2 WHERE id = $1`, [id, status]);
}

export async function allocateVirtualNumber(
  custPhone: string,
  provPhone: string,
  client?: { query: (sql: string, params?: any[]) => Promise<any> }
): Promise<VirtualNumber | null> {
  // MUST run inside the same transaction as insertSession: the FOR UPDATE row
  // lock only survives until the surrounding transaction ends, so calling this
  // on the autocommit pool would make the anti-collision check decorative.
  const db = client || getDb();
  // Least-loaded active VN that has no live session involving either phone AND
  // is out of its cooling window (a just-released number stays quarantined)
  const { rows } = await db.query(
    `SELECT vn.id, vn.number, vn.status, vn.telephony_vendor, vn.vendor_ref, vn.released_at, vn.created_at
     FROM masking.virtual_numbers vn
     WHERE vn.status = 'active'
       AND (vn.released_at IS NULL OR vn.released_at < now() - ($3::int * INTERVAL '1 minute'))
       AND NOT EXISTS (
         SELECT 1 FROM masking.call_sessions cs
         WHERE cs.virtual_number_id = vn.id
           AND cs.status IN ('active','grace')
           AND (cs.customer_phone IN ($1, $2) OR cs.provider_phone IN ($1, $2))
       )
     ORDER BY (
       SELECT count(*) FROM masking.call_sessions x
       WHERE x.virtual_number_id = vn.id AND x.status IN ('active','grace')
     ) ASC
     LIMIT 1
     FOR UPDATE OF vn SKIP LOCKED`,
    [custPhone, provPhone, NUMBER_COOLING_MINUTES]
  );
  // Clear the cooling stamp so the number is not considered "released" while live
  if (rows[0]?.id && rows[0].released_at) {
    await db.query(`UPDATE masking.virtual_numbers SET released_at = NULL WHERE id = $1`, [rows[0].id]);
    rows[0].released_at = null;
  }
  return rows[0] || null;
}

/**
 * Release a virtual number back to the pool with a cooling stamp. Called when
 * a session closes/cancels so the number is isolated before any reuse.
 */
export async function releaseVirtualNumber(virtualNumberId: string): Promise<void> {
  const db = getDb();
  await db.query(`UPDATE masking.virtual_numbers SET released_at = now() WHERE id = $1`, [virtualNumberId]);
}

export async function insertSessionInTx(
  client: { query: (sql: string, params?: any[]) => Promise<any> },
  params: {
    bookingId: string;
    virtualNumberId: string | null;
    customerPhone: string;
    providerPhone: string;
    status: SessionStatus;
    validFrom: Date;
    validUntil: Date;
    recordCalls?: boolean;
    bookingVersion?: number;
  }
): Promise<CallSession> {
  const { rows } = await client.query(
    `INSERT INTO masking.call_sessions
       (booking_id, virtual_number_id, customer_phone, provider_phone,
        status, valid_from, valid_until, record_calls, booking_version)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING *`,
    [
      params.bookingId,
      params.virtualNumberId,
      params.customerPhone,
      params.providerPhone,
      params.status,
      params.validFrom,
      params.validUntil,
      params.recordCalls ?? false,
      params.bookingVersion ?? 0,
    ]
  );
  return rows[0];
}

export async function dbLookupRoute(virtualNumber: string, callerPhone: string): Promise<Route | null> {
  const db = getDb();
  const { rows } = await db.query(
    `SELECT cs.id, cs.customer_phone, cs.provider_phone, cs.record_calls, cs.valid_until, cs.blocked, cs.status
     FROM masking.call_sessions cs
     JOIN masking.virtual_numbers vn ON vn.id = cs.virtual_number_id
     WHERE vn.number = $1
       AND cs.status IN ('active','grace')
       AND now() < cs.valid_until
       AND cs.blocked = false
       AND (cs.customer_phone = $2 OR cs.provider_phone = $2)
     LIMIT 1`,
    [virtualNumber, callerPhone]
  );
  if (rows.length === 0) return null;
  const s = rows[0] as CallSession;
  const dest = callerPhone === s.customer_phone ? s.provider_phone : s.customer_phone;
  return { session_id: s.id, dest_phone: dest, record_calls: s.record_calls, valid_until: s.valid_until };
}

// ─── Outbox Command Handler ────────────────────────────────────────────────

export interface CommandReceipt {
  applied: boolean;
  session_id: string | null;
  previous_status: SessionStatus | null;
  new_status: SessionStatus | null;
  booking_version: number;
}

/**
 * Apply a masking lifecycle command from the transactional outbox.
 *
 * Version guard: the incoming booking_version must be >= the stored
 * booking_version on the live session (if any). A stale command (lower
 * version) returns { applied: false } so the caller can treat it as a
 * no-op rather than an error.
 *
 * open_session: idempotent — if a live session already exists at the same
 * or higher version, returns applied:false. Otherwise updates the version.
 *
 * cancel_session: idempotent — if no live session exists, returns
 * applied:false. Otherwise cancels it.
 */
export async function applyMaskingCommand(params: {
  commandId: string;
  bookingId: string;
  bookingVersion: number;
  commandType: 'open_session' | 'cancel_session';
}): Promise<CommandReceipt> {
  const db = getDb();

  // Check for existing live session
  const { rows: existing } = await db.query(
    `SELECT id, status, booking_version FROM masking.call_sessions
     WHERE booking_id = $1 AND status IN ('pending','active','grace')
     LIMIT 1`,
    [params.bookingId]
  );

  if (params.commandType === 'open_session') {
    if (existing.length > 0) {
      const session = existing[0];
      // Already have a live session — only update if the new version is higher
      if (Number(session.booking_version) >= params.bookingVersion) {
        return {
          applied: false,
          session_id: session.id,
          previous_status: session.status,
          new_status: session.status,
          booking_version: Number(session.booking_version),
        };
      }
      // Update the existing session's version stamp
      await db.query(
        `UPDATE masking.call_sessions SET booking_version = $1 WHERE id = $2`,
        [params.bookingVersion, session.id]
      );
      return {
        applied: true,
        session_id: session.id,
        previous_status: session.status,
        new_status: session.status,
        booking_version: params.bookingVersion,
      };
    }
    // No live session exists — the session must be opened by the in-process
    // masking module (it has the phone numbers etc.). The outbox command is
    // a signal that the booking is ready; the actual session creation happens
    // via the booking-service masking hooks.
    return {
      applied: false,
      session_id: null,
      previous_status: null,
      new_status: null,
      booking_version: params.bookingVersion,
    };
  }

  // cancel_session
  if (existing.length === 0) {
    return {
      applied: false,
      session_id: null,
      previous_status: null,
      new_status: null,
      booking_version: params.bookingVersion,
    };
  }

  const session = existing[0];
  // Version guard: don't cancel if the stored version is already higher
  if (Number(session.booking_version) > params.bookingVersion) {
    return {
      applied: false,
      session_id: session.id,
      previous_status: session.status,
      new_status: session.status,
      booking_version: Number(session.booking_version),
    };
  }

  await db.query(
    `UPDATE masking.call_sessions
     SET status = 'cancelled', closed_at = now(), booking_version = $1
     WHERE id = $2`,
    [params.bookingVersion, session.id]
  );

  return {
    applied: true,
    session_id: session.id,
    previous_status: session.status,
    new_status: 'cancelled',
    booking_version: params.bookingVersion,
  };
}


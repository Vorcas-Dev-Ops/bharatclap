import { PoolClient } from 'pg';
import { getDb } from '../config/db';
import { providerLifecycleBlock } from '../middleware/providerLifecycle';

/**
 * Shared assignment primitives used by every path that puts (or moves) a
 * partner onto a booking:
 *   - assignProviderInternal  (auto-dispatch accept / partner accept)
 *   - adminAssignProvider     (admin direct assign)
 *   - adminReassignProvider   (admin reassign before the job starts)
 *
 * Keeping the provider-identity resolution, the outbox event, and the
 * assignment_history write in one place guarantees the admin path behaves
 * exactly like the normal flow downstream (masking + notifications are driven
 * off the same booking state and the same ProviderAssigned outbox event).
 */

export type AssignmentSource = 'admin' | 'auto_dispatch' | 'partner_accept';

export interface ProviderIdentity {
  providerId: string;  // provider.providers.id
  userId: string;      // auth.users.id (this is what booking.bookings.provider_id stores)
}

/**
 * Resolve a provider reference (either a providers.id or a users.id, incl.
 * legacy mongo ids) into both canonical ids. Returns null when no provider row
 * matches so callers can fail cleanly.
 */
export async function resolveProviderIdentity(
  executor: PoolClient | ReturnType<typeof getDb>,
  ref: string
): Promise<ProviderIdentity | null> {
  if (!ref) return null;
  const res = await executor.query(
    `SELECT id::text AS provider_id, user_id::text AS user_id
     FROM provider.providers
     WHERE (id = public.try_uuid($1) OR user_id = public.try_uuid($1) OR legacy_mongo_id = $1)
       AND deleted_at IS NULL
     LIMIT 1`,
    [String(ref)]
  );
  if (res.rows.length === 0) return null;
  return { providerId: String(res.rows[0].provider_id), userId: String(res.rows[0].user_id) };
}

export interface AssignmentGate {
  code: string;
  message: string;
}

/**
 * HARD assignment gate — the checks that an eligibility override must NEVER
 * bypass: the partner exists, is not deleted, is not suspended/blocked, and has
 * been approved (not rejected / not pending). This reads provider.providers
 * directly through booking-service's own DB connection, so it stays enforced
 * even when provider-service is unavailable (which is exactly when an override
 * is most tempting). Soft checks — service/area match, time-slot conflicts and
 * COD limits — are the only things override is allowed to relax, and those are
 * handled separately by the provider-service eligibility endpoint.
 *
 * Returns a gate object to reject with, or null when the provider is allowed.
 */
export async function hardAssignmentGate(
  executor: PoolClient | ReturnType<typeof getDb>,
  providerId: string
): Promise<AssignmentGate | null> {
  const res = await executor.query(
    `SELECT status, kyc_status, onboarding_status, deleted_at::text AS deleted_at
     FROM provider.providers
     WHERE (id = public.try_uuid($1) OR user_id = public.try_uuid($1) OR legacy_mongo_id = $1)
     LIMIT 1`,
    [String(providerId)]
  );
  if (res.rows.length === 0) {
    return { code: 'PROVIDER_NOT_FOUND', message: 'Provider not found.' };
  }
  const p = res.rows[0];
  if (p.deleted_at) {
    return { code: 'PROVIDER_DELETED', message: 'Provider account has been deleted.' };
  }
  // suspended / blocked are the shared lifecycle gate (suspended precedes blocked).
  const lifecycle = providerLifecycleBlock({ status: p.status });
  if (lifecycle) return { code: lifecycle.code, message: lifecycle.message };
  // Rejection and non-approval are hard: only a verified+APPROVED partner may be assigned.
  if (p.onboarding_status === 'REJECTED' || p.kyc_status === 'rejected') {
    return { code: 'PROVIDER_REJECTED', message: 'Provider application was rejected.' };
  }
  if (p.kyc_status !== 'verified' || p.onboarding_status !== 'APPROVED') {
    return {
      code: 'PROVIDER_NOT_APPROVED',
      message: `Provider is not approved (kyc=${p.kyc_status}, onboarding=${p.onboarding_status}).`
    };
  }
  return null;
}

/**
 * Append an immutable row to booking.assignment_history.
 *
 * NOTE: the caller MUST await this. It used to be error-swallowed, but in
 * PostgreSQL an error inside an open transaction aborts it, so the `.catch()`
 * never protected the assignment — it only HID the failure while the COMMIT
 * silently became a ROLLBACK. The daily booking quota counts this ledger, so
 * a missing row would mean a counted assignment without a ledger row. The
 * failure is now surfaced (D6 / Part F).
 */
export async function recordAssignmentHistory(
  executor: PoolClient | ReturnType<typeof getDb>,
  params: {
    bookingId: string;
    fromProviderId?: string | null;
    toProviderId: string;
    assignedBy?: string | null;
    source: AssignmentSource;
    overrideUsed?: boolean;
    /** TRUE when the assignment was allowed past the daily booking limit by an
     *  explicit admin override (migration 090). */
    dailyLimitOverride?: boolean;
    reason?: string | null;
  }
): Promise<void> {
  await executor.query(
    `INSERT INTO booking.assignment_history
       (booking_id, from_provider_id, to_provider_id, assigned_by, source, override_used, daily_limit_override, reason)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      params.bookingId,
      params.fromProviderId || null,
      params.toProviderId,
      params.source === 'admin' ? (params.assignedBy || null) : null,
      params.source,
      params.overrideUsed === true,
      params.dailyLimitOverride === true,
      params.reason || null
    ]
  );
}

/**
 * The single "provider assigned" outbox event every flow must emit. Downstream
 * consumers (masking session reconciliation, notifications fan-out) key off
 * this event_id, which is idempotent per (booking, provider).
 */
export async function emitProviderAssignedOutbox(
  executor: PoolClient | ReturnType<typeof getDb>,
  params: {
    bookingId: string;
    bookingDisplayId?: string;
    userId: string;
    providerId: string;
    source: AssignmentSource;
  }
): Promise<void> {
  const eventId = `provider.assigned:${params.bookingId}:${params.providerId}`;
  await executor.query(
    `INSERT INTO booking.event_outbox (event_id, event_type, payload, status)
     VALUES ($1, 'ProviderAssigned', $2, 'PENDING')
     ON CONFLICT (event_id) DO NOTHING`,
    [
      eventId,
      JSON.stringify({
        bookingId: params.bookingId,
        bookingDisplayId: params.bookingDisplayId,
        userId: params.userId,
        providerId: params.providerId,
        source: params.source,
        acceptedAt: new Date().toISOString()
      })
    ]
  );
}

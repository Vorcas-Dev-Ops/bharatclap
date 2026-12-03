/**
 * dailyBookingQuota.ts
 *
 * The AUTHORITATIVE half of the daily booking limit (D6 / D7 / D16 / D19).
 *
 * The provider-service candidate filter is only ADVISORY — it keeps a partner
 * who is at the limit out of the candidate pool. This module is the gate that
 * actually decides, and it runs INSIDE the assignment transaction, under a
 * provider+IST-day advisory lock, so two concurrent accepts for the same
 * partner cannot both pass.
 *
 * The counting source is the append-only `booking.assignment_history` ledger.
 * A booking that was assigned and later cancelled, released, expired or
 * un-assigned STILL counts — cancelling must not release the slot.
 *
 * All the SQL comes from `@bharatclap/shared`, so this gate and the
 * provider-service filter read byte-identical SQL and can never disagree.
 */
import { getDb } from '../config/db';
import {
  DEFAULT_DAILY_BOOKING_LIMIT,
  buildDailyQuotaCountSql,
} from '@bharatclap/shared';

/**
 * Anything that can run a query.
 *
 * In production this is the transaction client (`pg.PoolClient`) or the pool.
 * The tests drive the same code with a dedicated `pg.Client`, so the contract
 * is deliberately structural: a `query(text, values)` method is enough.
 */
export type QuotaExecutor = {
  query: (text: string, values?: any[]) => Promise<any>;
};

/**
 * Thrown when a partner has reached the daily booking limit.
 *
 * The HTTP contract is 409 with
 *   { code: 'DAILY_LIMIT_REACHED', message, limit, used }
 */
export class DailyLimitReachedError extends Error {
  public readonly status = 409;
  public readonly code = 'DAILY_LIMIT_REACHED';
  public readonly limit: number;
  public readonly used: number;

  constructor(limit: number, used: number) {
    super(
      `Provider has reached the daily booking limit of ${limit} (used: ${used}).`
    );
    this.name = 'DailyLimitReachedError';
    this.limit = limit;
    this.used = used;
  }
}

/**
 * The daily booking limit, read FRESH from `provider.dispatch_settings`.
 *
 * Deliberately not cached: the limit is an operational control an operator
 * expects to take effect immediately, and this read happens once per
 * assignment attempt (not in a hot loop).
 *
 * A missing / unreadable row falls back to the shared default (5).
 */
export async function getDailyBookingLimit(
  executor: QuotaExecutor = getDb()
): Promise<number> {
  try {
    const res = await executor.query(
      `SELECT settings->>'dailyBookingLimit' AS limit_value
         FROM provider.dispatch_settings
        ORDER BY created_at ASC
        LIMIT 1`
    );
    const raw = res.rows[0]?.limit_value;
    // A MISSING key must fall back to the default, not to 0 — 0 means "no
    // daily cap", so treating a missing setting as 0 would silently disable
    // the quota instead of enforcing the documented default of 5.
    if (raw === null || raw === undefined || raw === '') {
      return DEFAULT_DAILY_BOOKING_LIMIT;
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_DAILY_BOOKING_LIMIT;
    return Math.floor(parsed);
  } catch (_) {
    // A read failure must not silently disable the quota, and it must not
    // take the assignment path down either — the shared default is the safe
    // middle ground.
    return DEFAULT_DAILY_BOOKING_LIMIT;
  }
}

/** A sentinel id that matches no booking — used when there is nothing to exclude. */
const NO_BOOKING_SENTINEL = '00000000-0000-0000-0000-000000000000';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * How many bookings has this partner been assigned in the current IST day?
 *
 * `excludeBookingId` names the booking that is currently being assigned. It
 * MUST be excluded, otherwise the reconciliation term would count the very
 * assignment that is being decided on.
 */
export async function countDailyQuota(
  executor: QuotaExecutor,
  params: {
    providerDocId: string;
    providerUserId: string;
    excludeBookingId?: string | null;
  }
): Promise<number> {
  const sql = buildDailyQuotaCountSql('$1', '$2', '$3');
  const excludeBookingId =
    params.excludeBookingId && UUID_RE.test(params.excludeBookingId)
      ? params.excludeBookingId
      : NO_BOOKING_SENTINEL;
  const res = await executor.query(sql.text, [
    params.providerDocId,
    params.providerUserId,
    excludeBookingId,
  ]);
  return Number(res.rows[0]?.quota_used_today) || 0;
}

/**
 * The quota gate.
 *
 * Throws `DailyLimitReachedError` when the partner is already at the limit.
 * The caller MUST be inside the assignment transaction and MUST already hold
 * the quota advisory lock — the count is only stable while that lock is held.
 *
 * A limit of zero (or below) means "no daily cap"; the admin panel never
 * offers it.
 */
export async function assertWithinDailyLimit(
  executor: QuotaExecutor,
  params: {
    providerDocId: string;
    providerUserId: string;
    excludeBookingId?: string | null;
    limit?: number;
  }
): Promise<{ limit: number; used: number }> {
  const limit = params.limit ?? (await getDailyBookingLimit(executor));
  if (!Number.isFinite(limit) || limit <= 0) {
    return { limit: 0, used: 0 };
  }

  const used = await countDailyQuota(executor, {
    providerDocId: params.providerDocId,
    providerUserId: params.providerUserId,
    excludeBookingId: params.excludeBookingId,
  });

  if (used >= limit) {
    throw new DailyLimitReachedError(limit, used);
  }

  return { limit, used };
}
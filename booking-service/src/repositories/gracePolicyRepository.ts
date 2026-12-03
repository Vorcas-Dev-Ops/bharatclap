/**
 * gracePolicyRepository.ts — versioned just-booked grace policy (cancel / modify).
 *
 * Two server-authoritative windows anchored to booking.created_at, priced from a
 * single ACTIVE grace_policies version row:
 *   * cancel  within free_cancel_minutes  -> cancel_fee waived (full refund);
 *     after                              -> cancel_fee deducted from the refund;
 *   * modify  within free_modify_minutes  -> modify_fee waived;
 *     after                              -> modify_fee folded into the SINGLE
 *     scope-change payment obligation.
 *
 * Unlike reschedulePolicyRepository (which falls back to env at version 0), this
 * FAILS CLOSED: getActivePolicy throws GRACE_POLICY_UNAVAILABLE when no effective
 * row exists, so a caller can NEVER treat a missing policy as "free". Env values
 * seed the table only; they are never a runtime second source of truth.
 *
 * Money convention: fees are rupees NUMERIC(12,2) — the SAME unit as every other
 * amendment money column (delta_amount, booking_amendment_payments.amount). No
 * paise conversion happens here.
 */
import { getDb } from '../config/db';
import { withTransaction } from '@bharatclap/shared';

export interface GracePolicy {
  id: string;
  free_cancel_minutes: number;
  cancel_fee: number;
  free_modify_minutes: number;
  modify_fee: number;
  policy_version: number;
  effective_at: string;
}

// Advisory-lock namespace for serialising policy-version allocation. A single
// bigint key; the unique index uq_grace_policy_version is only a backstop.
const GRACE_POLICY_ADVISORY_KEY = 710710710710710710n;

export class GracePolicyUnavailableError extends Error {
  code = 'GRACE_POLICY_UNAVAILABLE';
  constructor() {
    super('No effective grace policy is available; refusing to treat the action as free');
    this.name = 'GracePolicyUnavailableError';
  }
}

const mapRow = (row: any): GracePolicy => ({
  id: String(row.id),
  free_cancel_minutes: Number(row.free_cancel_minutes || 0),
  cancel_fee: Number(row.cancel_fee || 0),
  free_modify_minutes: Number(row.free_modify_minutes || 0),
  modify_fee: Number(row.modify_fee || 0),
  policy_version: Number(row.policy_version || 0),
  effective_at: row.effective_at ? new Date(row.effective_at).toISOString() : new Date().toISOString(),
});

export const GracePolicyRepository = {
  /**
   * The ACTIVE policy: the latest row whose effective_at has already arrived,
   * breaking ties on policy_version. FAILS CLOSED (throws) when none exists —
   * the caller must not treat a missing policy as free.
   */
  async getActivePolicy(executor?: any): Promise<GracePolicy> {
    const db = executor || getDb();
    const res = await db.query(
      `SELECT * FROM booking.grace_policies
       WHERE effective_at <= NOW()
       ORDER BY effective_at DESC, policy_version DESC
       LIMIT 1`
    );
    if (!res.rows[0]) throw new GracePolicyUnavailableError();
    return mapRow(res.rows[0]);
  },

  /**
   * Insert a NEW version (never mutates an existing row). Version allocation is
   * serialised inside a transaction guarded by pg_advisory_xact_lock, so two
   * concurrent bumps cannot both read the same MAX and collide on the unique
   * index (the index remains a backstop, not the primary guard).
   */
  async createPolicyVersion(input: {
    free_cancel_minutes: number;
    cancel_fee: number;
    free_modify_minutes: number;
    modify_fee: number;
  }, executor?: any): Promise<GracePolicy> {
    const insert = async (client: any): Promise<GracePolicy> => {
      await client.query(`SELECT pg_advisory_xact_lock($1)`, [GRACE_POLICY_ADVISORY_KEY.toString()]);
      const res = await client.query(
        `WITH nxt AS (
           SELECT COALESCE(MAX(policy_version), 0) + 1 AS v FROM booking.grace_policies
         )
         INSERT INTO booking.grace_policies
           (free_cancel_minutes, cancel_fee, free_modify_minutes, modify_fee, policy_version, effective_at)
         SELECT $1::int, $2::numeric, $3::int, $4::numeric, nxt.v, NOW() FROM nxt
         RETURNING *`,
        [input.free_cancel_minutes, input.cancel_fee, input.free_modify_minutes, input.modify_fee]
      );
      return mapRow(res.rows[0]);
    };
    if (executor) return insert(executor);
    return withTransaction(getDb(), insert);
  },

  /** Full version history (read-only, for the admin policy screen + audit). */
  async listPolicyVersions(executor?: any): Promise<GracePolicy[]> {
    const db = executor || getDb();
    const res = await db.query(
      `SELECT * FROM booking.grace_policies ORDER BY policy_version DESC`
    );
    return res.rows.map(mapRow);
  },
};

export interface GraceFeeResult {
  fee: number;
  waived: boolean;
  waiver_reason: string | null;
  policy_version: number;
}

/**
 * Cancellation fee, evaluated at the SERVER cancellation-transaction time.
 *   * waived (0, 'FREE_GRACE_WINDOW') when now - created_at <= free_cancel_minutes;
 *   * otherwise the flat policy cancel_fee.
 * Missing created_at fails CLOSED (cannot prove the window is open -> charge the
 * fee rather than silently waive).
 */
export const resolveCancellationFee = (
  policy: GracePolicy,
  booking: { created_at?: Date | string | null },
  now: Date = new Date()
): GraceFeeResult => {
  const createdMs = booking.created_at ? new Date(booking.created_at).getTime() : NaN;
  const withinGrace = Number.isFinite(createdMs)
    && (now.getTime() - createdMs) <= policy.free_cancel_minutes * 60000;
  if (withinGrace) {
    return { fee: 0, waived: true, waiver_reason: 'FREE_GRACE_WINDOW', policy_version: policy.policy_version };
  }
  return { fee: policy.cancel_fee, waived: false, waiver_reason: null, policy_version: policy.policy_version };
};

/**
 * Modify (scope-change) fee, evaluated at REQUEST submission time and then
 * FROZEN into the quote: within free_modify_minutes -> 0, else the policy fee.
 * The resolved fee + policy_version stay fixed for the quote's lifetime, so a
 * later policy bump cannot change an issued quote.
 */
export const resolveModifyFee = (
  policy: GracePolicy,
  booking: { created_at?: Date | string | null },
  requestNow: Date = new Date()
): GraceFeeResult => {
  const createdMs = booking.created_at ? new Date(booking.created_at).getTime() : NaN;
  const withinGrace = Number.isFinite(createdMs)
    && (requestNow.getTime() - createdMs) <= policy.free_modify_minutes * 60000;
  if (withinGrace) {
    return { fee: 0, waived: true, waiver_reason: 'FREE_GRACE_WINDOW', policy_version: policy.policy_version };
  }
  return { fee: policy.modify_fee, waived: false, waiver_reason: null, policy_version: policy.policy_version };
};

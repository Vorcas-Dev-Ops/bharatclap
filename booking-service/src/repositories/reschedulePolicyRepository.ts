/**
 * reschedulePolicyRepository.ts — versioned customer reschedule policy.
 *
 * Distinct from booking.refund_policies (which carries NO reschedule fields):
 * a reschedule fee is a flat, versioned policy amount plus a free-grace window.
 * Rows are append-only by version: an admin change inserts a NEW policy_version
 * rather than mutating history, so a quote's fee stays attributable to the exact
 * policy version that produced it (recorded in the amendment proposed_snapshot).
 *
 * Money convention: fee_amount is rupees NUMERIC(12,2) — the SAME unit as every
 * other amendment money column (delta_amount, booking_amendment_payments.amount,
 * booking_financial_snapshots.reschedule_fee). No paise conversion happens here.
 */
import { getDb } from '../config/db';

export interface ReschedulePolicy {
  id: string;
  fee_amount: number;
  free_within_minutes: number;
  policy_version: number;
  effective_at: string;
}

const mapRow = (row: any): ReschedulePolicy => ({
  id: String(row.id),
  fee_amount: Number(row.fee_amount || 0),
  free_within_minutes: Number(row.free_within_minutes || 0),
  policy_version: Number(row.policy_version || 1),
  effective_at: row.effective_at ? new Date(row.effective_at).toISOString() : new Date().toISOString(),
});

// Env fallbacks keep the resolver functional even before migration 070's seed
// row is present in an environment (dev/CI). Seeded DB values always win.
const DEFAULT_FEE = Number(process.env.RESCHEDULE_FEE) || 75;
const DEFAULT_GRACE_MIN = Number(process.env.RESCHEDULE_FREE_WITHIN_MINUTES ?? 2);

export const ReschedulePolicyRepository = {
  /** Highest-numbered policy version — the one a new quote must price against. */
  async getActivePolicy(executor?: any): Promise<ReschedulePolicy> {
    const db = executor || getDb();
    const res = await db.query(
      `SELECT * FROM booking.reschedule_policies
       ORDER BY policy_version DESC LIMIT 1`
    );
    if (res.rows[0]) return mapRow(res.rows[0]);
    // Fail-safe: no policy row yet. Return the env/default policy at version 0
    // so quoting never hard-fails; a seeded row supersedes it immediately.
    return {
      id: '00000000-0000-0000-0000-000000000000',
      fee_amount: DEFAULT_FEE,
      free_within_minutes: DEFAULT_GRACE_MIN,
      policy_version: 0,
      effective_at: new Date().toISOString(),
    };
  },

  /**
   * Insert a NEW version (never mutates an existing row). version = MAX + 1,
   * computed inside the statement and guarded by uq_reschedule_policy_version.
   */
  async createPolicyVersion(input: {
    fee_amount: number;
    free_within_minutes: number;
  }, executor?: any): Promise<ReschedulePolicy> {
    const db = executor || getDb();
    const res = await db.query(
      `WITH nxt AS (
         SELECT COALESCE(MAX(policy_version), 0) + 1 AS v FROM booking.reschedule_policies
       )
       INSERT INTO booking.reschedule_policies (fee_amount, free_within_minutes, policy_version, effective_at)
       SELECT $1::numeric, $2::int, nxt.v, NOW() FROM nxt
       RETURNING *`,
      [input.fee_amount, input.free_within_minutes]
    );
    return mapRow(res.rows[0]);
  },

  /** Full version history (read-only, for the admin policy screen). */
  async listPolicyVersions(executor?: any): Promise<ReschedulePolicy[]> {
    const db = executor || getDb();
    const res = await db.query(
      `SELECT * FROM booking.reschedule_policies ORDER BY policy_version DESC`
    );
    return res.rows.map(mapRow);
  },
};

/**
 * Resolve the fee a reschedule quote must show, from the ACTIVE policy version.
 *   * waived (fee = 0) when the booking has NOT yet been accepted by a provider
 *     (status pending / provider_searching) — nothing to disrupt; OR
 *   * waived within the free-grace window (created_at within
 *     free_within_minutes of now) — a just-booked slot can be moved freely;
 *   * otherwise the flat policy fee.
 * Returns the amount (rupees), the version it came from, and WHY (so the UI can
 * render "Free reschedule" vs "A reschedule fee of RsX will apply").
 */
export const resolveRescheduleFee = (
  policy: ReschedulePolicy,
  booking: { status: string; created_at?: Date | string | null; scheduled_at?: Date | string | null }
): { fee: number; waived: boolean; waiver_reason: string | null; policy_version: number } => {
  const accepted = !['pending', 'provider_searching'].includes(String(booking.status));
  if (!accepted) {
    return { fee: 0, waived: true, waiver_reason: 'NOT_YET_ACCEPTED', policy_version: policy.policy_version };
  }
  const createdMs = booking.created_at ? new Date(booking.created_at).getTime() : NaN;
  const withinGrace = Number.isFinite(createdMs)
    && (Date.now() - createdMs) <= policy.free_within_minutes * 60000;
  if (withinGrace) {
    return { fee: 0, waived: true, waiver_reason: 'FREE_GRACE_WINDOW', policy_version: policy.policy_version };
  }
  return { fee: policy.fee_amount, waived: false, waiver_reason: null, policy_version: policy.policy_version };
};

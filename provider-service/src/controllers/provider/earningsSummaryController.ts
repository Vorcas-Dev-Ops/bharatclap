import { Response } from 'express';
import { Money } from '@bharatclap/shared';
import { AuthRequest } from '../../middleware/authMiddleware';
import { getDb } from '../../config/db';

/**
 * Admin Provider Earnings read surface (Phase 1) — provider-service owns
 * `provider.provider_settlements`, so this reads ONLY the provider schema. It
 * never joins booking/payment/refund/catalog (Correction B): the admin BFF
 * composes provider earnings with revenue and refund lanes by id.
 *
 * Lane separation (do-not-mix, Correction E):
 *   - commission (ex-GST) and GST-on-commission are kept distinct;
 *   - TDS / TCS are statutory withholdings on the provider side, never revenue;
 *   - net_payable (owed to the provider) is the provider's receivable and is
 *     NEVER reported as BharatClap revenue.
 *
 * Date basis (Correction D): earnings lanes (gross / commission / taxes / owed)
 * are windowed on the settlement ELIGIBILITY timestamp (`created_at`); the PAID
 * lane is windowed on the actual transfer COMPLETION timestamp
 * (`payout_completed_at`) and counts ONLY rows that are both `status='paid'` AND
 * carry a non-null `payout_completed_at`. A payout that has merely been
 * initiated / requested (ready_for_payout, pending_hold, cod_pending, failed) is
 * NOT "paid" (acceptance gate 5). Because a settlement is exactly one row per
 * booking (ux_settlement_booking) and payout completion is keyed by a unique
 * `payout_idempotency_key`, a duplicate payout webhook cannot add a second
 * completed row, so the paid total cannot be inflated (acceptance gate 6).
 *
 * Money: each lane is a Postgres NUMERIC SUM returned as a string; the only JS
 * arithmetic (owed − paid) is done through shared/Money, never float.
 */

export interface EarningsRange {
  from?: Date;
  to?: Date;
  tz: string;
}

// Pure SQL builder so tests can run the exact production aggregate over seeded
// fixtures without an HTTP harness. Placeholders:
//   $1 = from (nullable), $2 = to (nullable)
//
// The requested timezone is deliberately NOT a bind parameter: both windows
// compare absolute instants (created_at / payout_completed_at are timestamptz),
// so the zone only labels the response. Passing it as a third bind value made
// Postgres reject every request with
// "bind message supplies 3 parameters, but prepared statement requires 2".
export function buildEarningsSummarySql(range: EarningsRange): { sql: string; params: any[] } {
  const earningsWindow = `
    ($1::timestamptz IS NULL OR created_at >= $1)
    AND ($2::timestamptz IS NULL OR created_at <  $2)`;
  const payoutWindow = `
    ($1::timestamptz IS NULL OR payout_completed_at >= $1)
    AND ($2::timestamptz IS NULL OR payout_completed_at <  $2)`;

  const sql = `
    SELECT
      COUNT(*) FILTER (WHERE ${earningsWindow})::int                                          AS settlement_count,
      COALESCE(SUM(gross_amount)        FILTER (WHERE ${earningsWindow}), 0)::text            AS gross_service_value,
      COALESCE(SUM(commission_amount)   FILTER (WHERE ${earningsWindow}), 0)::text            AS commission,
      COALESCE(SUM(gst_on_commission)   FILTER (WHERE ${earningsWindow}), 0)::text            AS gst_on_commission,
      COALESCE(SUM(tds_amount)          FILTER (WHERE ${earningsWindow}), 0)::text            AS tds,
      COALESCE(SUM(tcs_amount)          FILTER (WHERE ${earningsWindow}), 0)::text            AS tcs,
      COALESCE(SUM(refund_amount)       FILTER (WHERE ${earningsWindow}), 0)::text            AS refund_adjustment,
      COALESCE(SUM(net_payable_amount)  FILTER (WHERE ${earningsWindow}), 0)::text            AS net_payable_owed,
      COALESCE(SUM(net_payable_amount)  FILTER (WHERE ${earningsWindow}
              AND status = 'paid' AND payout_completed_at IS NOT NULL), 0)::text              AS paid_by_eligibility,
      -- PAID on its own transfer-completion basis (Correction D): only confirmed
      -- completed payouts, deduped by settlement id (one row per booking).
      COALESCE(SUM(net_payable_amount)  FILTER (WHERE status = 'paid'
              AND payout_completed_at IS NOT NULL AND ${payoutWindow}), 0)::text              AS paid,
      -- PENDING payout = owed (this window) not yet confirmed completed.
      COALESCE(SUM(net_payable_amount)  FILTER (WHERE ${earningsWindow}
              AND NOT (status = 'paid' AND payout_completed_at IS NOT NULL)), 0)::text        AS pending_payout,
      COUNT(*) FILTER (WHERE status = 'paid' AND payout_completed_at IS NOT NULL
              AND ${payoutWindow})::int                                                       AS completed_payout_count,
      COUNT(*) FILTER (WHERE status = 'ready_for_payout')::int                                AS ready_for_payout_count,
      COUNT(*) FILTER (WHERE status = 'pending_hold')::int                                    AS pending_hold_count,
      COUNT(*) FILTER (WHERE status = 'cod_pending')::int                                     AS cod_pending_count,
      COUNT(*) FILTER (WHERE status = 'failed')::int                                          AS failed_count
    FROM provider.provider_settlements`;

  return { sql, params: [range.from ?? null, range.to ?? null] };
}

// @desc    Provider earnings summary across distinct financial lanes.
// @route   GET /api/providers/admin/earnings-summary
// @access  Private/Admin (finance:provider_earnings_view)
export const getProviderEarningsSummary = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const tz = String(req.query.tz || 'Asia/Kolkata');
    const fromStr = String(req.query.from || '').trim();
    const toStr = String(req.query.to || '').trim();
    const { sql, params } = buildEarningsSummarySql({
      from: fromStr ? new Date(fromStr) : undefined,
      to: toStr ? new Date(toStr) : undefined,
      tz,
    });

    const r = (await db.query(sql, params)).rows[0] || {};

    // owed − paid, via Money (never float). paid is on the transfer-completion
    // basis; pending already excludes completed rows at the SQL level.
    const owed = Money.from(r.net_payable_owed || 0);

    res.json({
      success: true,
      data: {
        dateBasis: {
          earnings: 'settlement_eligibility_ts', // created_at
          paid: 'payout_completion_ts', // payout_completed_at
        },
        timezone: tz,
        settlementCount: Number(r.settlement_count || 0),
        lanes: {
          grossServiceValue: r.gross_service_value || '0.00',
          commission: r.commission || '0.00',
          gstOnCommission: r.gst_on_commission || '0.00',
          tds: r.tds || '0.00',
          tcs: r.tcs || '0.00',
          refundAdjustment: r.refund_adjustment || '0.00',
          netPayableOwed: r.net_payable_owed || '0.00',
          paid: r.paid || '0.00',
          pendingPayout: r.pending_payout || '0.00',
        },
        // Reconciliation: pending = owed − completed-on-eligibility-basis. This
        // is exposed so the BFF/UI can prove owed = paid(eligibility) + pending.
        paidByEligibilityBasis: r.paid_by_eligibility || '0.00',
        pendingCheck: owed.sub(Money.from(r.paid_by_eligibility || 0)).toPg(),
        payoutStatus: {
          completed: Number(r.completed_payout_count || 0),
          readyForPayout: Number(r.ready_for_payout_count || 0),
          pendingHold: Number(r.pending_hold_count || 0),
          codPending: Number(r.cod_pending_count || 0),
          failed: Number(r.failed_count || 0),
        },
        // net_payable is the provider's receivable, NOT platform revenue — kept
        // separate so no caller can fold it into a revenue total.
        _note: 'net_payable_owed is provider receivable, not BharatClap revenue.',
      },
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
};

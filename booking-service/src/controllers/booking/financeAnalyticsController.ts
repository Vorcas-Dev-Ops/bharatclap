import { Response } from 'express';
import { Money, VOID_BOOKING_STATUSES } from '@bharatclap/shared';
import { AuthRequest } from '../../middleware/authMiddleware';
import { getDb } from '../../config/db';

/**
 * Admin Finance & Revenue read surfaces (Phase 1) — booking-service owns the
 * per-booking financial truth, so these endpoints read ONLY the booking schema
 * (`booking.booking_financial_snapshots`, `booking.bookings`,
 * `booking.booking_payment_collections`). They never join payment.*, refund.*,
 * provider.* or catalog.* — cross-domain composition happens in the admin BFF
 * (Mandatory Correction B: respect service ownership).
 *
 * Authoritative basis (verified against schema, no migration):
 *   - Latest APPLIED snapshot per booking. `booking_financial_snapshots` is
 *     INSERT-only (initial v1 + a CAS-gated apply writes a higher version) and
 *     has NO status column; a pending/rejected amendment lives only in
 *     `booking_amendments.proposed_snapshot` (JSONB) and never enters this
 *     table. So `DISTINCT ON (booking_id) ORDER BY snapshot_version DESC` is
 *     provably the latest applied snapshot, and each booking is counted once
 *     (Mandatory Correction A; acceptance gates 1 & 2).
 *   - Date basis = the financial application/effective timestamp, i.e. the
 *     snapshot's own `created_at` (the moment that version became the applied
 *     state), bucketed on the requested timezone (Mandatory Correction D).
 *
 * Money: every lane is summed as Postgres NUMERIC (exact decimal) and returned
 * as a string; only the derived "recognized revenue" is combined through
 * shared/Money so no float arithmetic ever touches a total. Lanes are kept
 * SEPARATE (platform fee ≠ commission; GST/TDS/TCS are not revenue) so the
 * frontend can never mix them (Mandatory Correction E; acceptance gate rules).
 */

// Bookings whose applied snapshot must not contribute to recognized revenue:
// a void booking is excluded; refund reversals are handled on the payment/
// refund lanes in the BFF, never by mutating a snapshot here.
const VOID_STATUSES: string[] = [...VOID_BOOKING_STATUSES];

const VOID_ARRAY_PARAM = [VOID_STATUSES];

// Latest APPLIED snapshot per booking, chosen BEFORE any date window (Mandatory
// Correction A / gap G1). The snapshot table is INSERT-only with no status
// column, so the highest snapshot_version per live (non-void, non-deleted)
// booking IS its authoritative applied state. We must pick that latest row per
// booking FIRST and only THEN window on the chosen snapshot's own application
// timestamp — filtering candidate rows before the DISTINCT ON would let a
// booking whose newest snapshot falls outside the range be reported using a
// superseded (older) version, which would double-count money across periods and
// violate acceptance gate 1. The range is therefore applied to `ranked` (alias
// r) after dedup, never inside it.
function latestAppliedSnapshotCte(
  rangeClause: string,
  opts: { withSubservice?: boolean } = {}
): string {
  const cols = opts.withSubservice ? 's.*, b.subservice_id' : 's.*';
  return `
    WITH ranked AS (
      SELECT DISTINCT ON (s.booking_id) ${cols}
      FROM booking.booking_financial_snapshots s
      JOIN booking.bookings b ON b.id = s.booking_id
      WHERE b.deleted_at IS NULL
        AND NOT (b.status = ANY($1::text[]))
      ORDER BY s.booking_id, s.snapshot_version DESC
    ),
    latest AS (
      SELECT r.* FROM ranked r
      WHERE 1 = 1 ${rangeClause}
    )`;
}

// Resolve optional ISO range bounds coming from the BFF (the single server-side
// range/timezone helper lives in admin-service; here we only apply our own
// event-basis column against the resolved absolute bounds).
function resolveRange(req: AuthRequest): { clause: string; params: any[]; tz: string } {
  const tz = String(req.query.tz || 'Asia/Kolkata');
  const from = String(req.query.from || '').trim();
  const to = String(req.query.to || '').trim();
  const params: any[] = [];
  const parts: string[] = [];
  let pos = 2; // $1 is reserved for the void-status array
  if (from) { params.push(new Date(from)); parts.push(`AND r.created_at >= $${pos++}`); }
  if (to) { params.push(new Date(to)); parts.push(`AND r.created_at < $${pos++}`); }
  return { clause: parts.join(' '), params, tz };
}

// @desc    Recognized platform-fee + commission revenue and separate statutory
//          lanes (GST/TDS/TCS are liabilities, NOT revenue), over the latest
//          applied snapshot per booking, on the financial-application basis.
// @route   GET /api/bookings/admin/finance/revenue-components
// @access  Private/Admin (finance:revenue_view)
export const getFinanceRevenueComponents = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const { clause, params, tz } = resolveRange(req);
    const cte = latestAppliedSnapshotCte(clause);

    const totalsRes = await db.query(
      `${cte}
       SELECT
         COUNT(*)::int                                                        AS booking_count,
         COALESCE(SUM(base_price + COALESCE(slot_charge,0) + COALESCE(surge,0) - COALESCE(discount_amount,0)), 0)::text AS gross_service_value,
         COALESCE(SUM(platform_fee_base), 0)::text                            AS platform_fee_revenue,
         COALESCE(SUM(platform_fee_gst), 0)::text                             AS platform_fee_gst,
         COALESCE(SUM(commission_amount), 0)::text                            AS commission_revenue,
         COALESCE(SUM(commission_gst_amount), 0)::text                        AS commission_gst,
         COALESCE(SUM(service_gst_amount), 0)::text                           AS service_gst,
         COALESCE(SUM(tds_amount), 0)::text                                   AS tds,
         COALESCE(SUM(tcs_amount), 0)::text                                   AS tcs,
         COALESCE(SUM(customer_payable), 0)::text                             AS customer_payable,
         COALESCE(SUM(provider_net_amount), 0)::text                          AS provider_net,
         COALESCE(SUM(cod_due_amount), 0)::text                               AS cod_due
       FROM latest`,
      [...VOID_ARRAY_PARAM, ...params]
    );

    const monthsRes = await db.query(
      `${cte}
       SELECT to_char(date_trunc('month', created_at AT TIME ZONE $${VOID_ARRAY_PARAM.length + params.length + 1}), 'YYYY-MM') AS month,
              COUNT(*)::int                                                     AS booking_count,
              COALESCE(SUM(platform_fee_base), 0)::text                         AS platform_fee_revenue,
              COALESCE(SUM(commission_amount), 0)::text                         AS commission_revenue,
              COALESCE(SUM(platform_fee_gst), 0)::text                          AS platform_fee_gst,
              COALESCE(SUM(commission_gst_amount), 0)::text                     AS commission_gst,
              COALESCE(SUM(service_gst_amount), 0)::text                        AS service_gst,
              COALESCE(SUM(tds_amount), 0)::text                                AS tds,
              COALESCE(SUM(tcs_amount), 0)::text                                AS tcs,
              COALESCE(SUM(customer_payable), 0)::text                          AS customer_payable,
              COALESCE(SUM(provider_net_amount), 0)::text                       AS provider_net,
              -- Recognized revenue + GST total computed in the DB (exact NUMERIC)
              -- so the frontend never re-adds two lanes to form a total.
              (COALESCE(SUM(platform_fee_base), 0) + COALESCE(SUM(commission_amount), 0))::text AS recognized_revenue,
              (COALESCE(SUM(platform_fee_gst), 0) + COALESCE(SUM(commission_gst_amount), 0) + COALESCE(SUM(service_gst_amount), 0))::text AS gst_total
       FROM latest
       GROUP BY 1
       ORDER BY 1 ASC`,
      [...VOID_ARRAY_PARAM, ...params, tz]
    );

    const t = totalsRes.rows[0] || {};
    // Recognized BharatClap revenue = platform-fee (ex-GST) + commission (ex-GST).
    // Combined via Money so no float ever touches the total. GST/TDS/TCS are NOT
    // included (they are liabilities/collected-on-behalf — Correction E).
    const recognizedRevenue = Money.from(t.platform_fee_revenue || 0)
      .add(Money.from(t.commission_revenue || 0))
      .toPg();

    res.json({
      success: true,
      data: {
        dateBasis: 'financial_application_ts', // snapshot.created_at (applied effective ts)
        timezone: tz,
        bookingCount: Number(t.booking_count || 0),
        lanes: {
          grossServiceValue: t.gross_service_value || '0.00',
          platformFeeRevenue: t.platform_fee_revenue || '0.00',
          platformFeeGst: t.platform_fee_gst || '0.00',
          commissionRevenue: t.commission_revenue || '0.00',
          commissionGst: t.commission_gst || '0.00',
          serviceGst: t.service_gst || '0.00',
          tds: t.tds || '0.00',
          tcs: t.tcs || '0.00',
          customerPayable: t.customer_payable || '0.00',
          providerNet: t.provider_net || '0.00',
          codDue: t.cod_due || '0.00',
        },
        // Explicitly separated so the UI can never fold a liability into revenue.
        recognizedRevenue,
        liabilities: {
          gstTotal: Money.from(t.platform_fee_gst || 0)
            .add(Money.from(t.commission_gst || 0))
            .add(Money.from(t.service_gst || 0))
            .toPg(),
          tds: t.tds || '0.00',
          tcs: t.tcs || '0.00',
        },
        monthly: monthsRes.rows.map((m: any) => ({
          month: m.month,
          bookingCount: Number(m.booking_count || 0),
          platformFeeRevenue: m.platform_fee_revenue,
          commissionRevenue: m.commission_revenue,
          platformFeeGst: m.platform_fee_gst,
          commissionGst: m.commission_gst,
          serviceGst: m.service_gst,
          tds: m.tds,
          tcs: m.tcs,
          customerPayable: m.customer_payable,
          providerNet: m.provider_net,
          recognizedRevenue: m.recognized_revenue,
          gstTotal: m.gst_total,
        })),
      },
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Revenue rollup keyed by booking subservice (the booking schema's own
//          classification FK). Category NAME resolution is done by the admin
//          BFF via catalog-service — booking-service never joins catalog.*
//          (Correction B). Amounts summed from the latest applied snapshot.
// @route   GET /api/bookings/admin/finance/by-category
// @access  Private/Admin (finance:revenue_view)
export const getFinanceByCategory = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const { clause, params } = resolveRange(req);
    // Attach the booking's subservice_id (a booking-schema FK) to the latest
    // snapshot; the BFF maps subservice→category and files unmapped into
    // 'Unclassified' (gate 7). No catalog join happens here.
    const cte = latestAppliedSnapshotCte(clause, { withSubservice: true });

    const rollRes = await db.query(
      `${cte}
       SELECT
         subservice_id::text                                                   AS subservice_id,
         COUNT(*)::int                                                         AS booking_count,
         COALESCE(SUM(base_price + COALESCE(slot_charge,0) + COALESCE(surge,0) - COALESCE(discount_amount,0)), 0)::text AS gross_service_value,
         COALESCE(SUM(platform_fee_base), 0)::text                             AS platform_fee_revenue,
         COALESCE(SUM(commission_amount), 0)::text                             AS commission_revenue,
         COALESCE(SUM(platform_fee_gst), 0)::text                              AS platform_fee_gst,
         COALESCE(SUM(commission_gst_amount), 0)::text                         AS commission_gst,
         COALESCE(SUM(service_gst_amount), 0)::text                            AS service_gst,
         COALESCE(SUM(tds_amount), 0)::text                                    AS tds,
         COALESCE(SUM(tcs_amount), 0)::text                                    AS tcs,
         COALESCE(SUM(customer_payable), 0)::text                              AS customer_payable,
         COALESCE(SUM(provider_net_amount), 0)::text                           AS provider_net
       FROM latest
       GROUP BY subservice_id
       ORDER BY gross_service_value DESC`,
      [...VOID_ARRAY_PARAM, ...params]
    );

    res.json({
      success: true,
      data: {
        dateBasis: 'financial_application_ts',
        // Per-subservice allocation: a booking counts once, under its own
        // subservice. Multi-item bookings carrying an item breakdown in
        // calc_inputs would be split by the BFF; today no snapshot carries an
        // item array, so every row is a whole booking (never redistributed).
        bySubservice: rollRes.rows.map((r: any) => ({
          subserviceId: r.subservice_id,
          bookingCount: Number(r.booking_count || 0),
          grossServiceValue: r.gross_service_value,
          platformFeeRevenue: r.platform_fee_revenue,
          commissionRevenue: r.commission_revenue,
          platformFeeGst: r.platform_fee_gst,
          commissionGst: r.commission_gst,
          serviceGst: r.service_gst,
          tds: r.tds,
          tcs: r.tcs,
          customerPayable: r.customer_payable,
          providerNet: r.provider_net,
        })),
      },
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Per-booking transaction rows from the booking schema only. Capture /
//          gateway status is NOT joined here — the admin BFF merges
//          payment-service capture data by booking id (Correction B). Collection
//          state comes from booking.booking_payment_collections (booking schema).
// @route   GET /api/bookings/admin/finance/transactions
// @access  Private/Admin (finance:transactions_view)
export const getFinanceTransactions = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const { clause, params } = resolveRange(req);
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
    const offset = (page - 1) * limit;

    const cte = latestAppliedSnapshotCte(clause);

    // Collection state is a booking-schema projection; latest collection row.
    const iFirst = VOID_ARRAY_PARAM.length + params.length + 1;
    const dataRes = await db.query(
      `${cte}
       SELECT
         b.booking_id                                                       AS booking_ref,
         b.id::text                                                         AS booking_id,
         b.subservice_id::text                                              AS subservice_id,
         b.status                                                           AS booking_status,
         b.payment_method                                                   AS payment_method,
         l.snapshot_version                                                 AS applied_snapshot_version,
         to_char(l.created_at AT TIME ZONE $${iFirst + 2}, 'YYYY-MM-DD')     AS applied_on,
         (l.base_price + COALESCE(l.slot_charge,0) + COALESCE(l.surge,0) - COALESCE(l.discount_amount,0))::text AS gross_service_value,
         l.platform_fee_base::text                                          AS platform_fee_revenue,
         l.platform_fee_gst::text                                           AS platform_fee_gst,
         l.commission_amount::text                                          AS commission_revenue,
         l.commission_gst_amount::text                                      AS commission_gst,
         l.service_gst_amount::text                                         AS service_gst,
         l.tds_amount::text                                                 AS tds,
         l.tcs_amount::text                                                 AS tcs,
         (l.platform_fee_gst + l.commission_gst_amount + l.service_gst_amount)::text AS gst_total,
         l.provider_net_amount::text                                        AS provider_net,
         l.customer_payable::text                                           AS customer_payable,
         coll.status                                                        AS collection_status,
         coll.collected_amount::text                                        AS collected_amount
       FROM latest l
       JOIN booking.bookings b ON b.id = l.booking_id
       LEFT JOIN LATERAL (
         SELECT c.status, c.collected_amount
         FROM booking.booking_payment_collections c
         WHERE c.booking_id = b.id
         ORDER BY c.created_at DESC LIMIT 1
       ) coll ON TRUE
       ORDER BY l.created_at DESC, l.booking_id DESC
       LIMIT $${iFirst} OFFSET $${iFirst + 1}`,
      [...VOID_ARRAY_PARAM, ...params, limit, offset, String(req.query.tz || 'Asia/Kolkata')]
    );

    const countRes = await db.query(
      `${cte} SELECT COUNT(*)::int AS n FROM latest`,
      [...VOID_ARRAY_PARAM, ...params]
    );
    const total = countRes.rows[0]?.n || 0;

    res.json({
      success: true,
      data: {
        dateBasis: 'financial_application_ts',
        rows: dataRes.rows.map((r: any) => ({
          bookingRef: r.booking_ref,
          bookingId: r.booking_id,
          subserviceId: r.subservice_id,
          bookingStatus: r.booking_status,
          paymentMethod: r.payment_method,
          appliedSnapshotVersion: Number(r.applied_snapshot_version || 0),
          appliedOn: r.applied_on,
          grossServiceValue: r.gross_service_value,
          platformFeeRevenue: r.platform_fee_revenue,
          platformFeeGst: r.platform_fee_gst,
          commissionRevenue: r.commission_revenue,
          commissionGst: r.commission_gst,
          serviceGst: r.service_gst,
          tds: r.tds,
          tcs: r.tcs,
          gstTotal: r.gst_total,
          providerNet: r.provider_net,
          customerPayable: r.customer_payable,
          collectionStatus: r.collection_status ?? null,
          collectedAmount: r.collected_amount ?? null,
        })),
        pagination: { page, limit, total, pages: Math.ceil(total / limit) || 1 },
      },
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
};

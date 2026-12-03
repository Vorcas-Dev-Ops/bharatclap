import { Response } from 'express';
import { AuthRequest } from '../middleware/authMiddleware';
import { getDb } from '../config/db';

/**
 * Admin Finance — captured customer collections + gateway-fee expense
 * (Phase 1). payment-service owns `payment.payments` and
 * `payment.financial_adjustments`, so this reads ONLY the payment schema.
 *
 * It deliberately does NOT touch `payment.refunds` (refund-service owns the
 * refund lifecycle) nor booking/provider tables — the admin BFF merges the
 * refund lane from refund-service and computes net collected (Correction B).
 *
 * Money is summed as Postgres NUMERIC and returned as strings — never float.
 *
 * Date basis (Correction D): captured collections are windowed on the payment
 * capture event. `payment.payments` has NO dedicated capture timestamp, so the
 * authoritative proxy is the row's last state-change time (`updated_at`) for
 * rows in `Captured` status; this basis is LABELED in the response so the UI
 * states it plainly rather than implying a stricter guarantee than the data
 * provides.
 *
 * Gateway fee (Correction E): platform fees/expense are ONLY subtracted when a
 * real expense record exists. `financial_adjustments` has no GATEWAY_FEE rows
 * in this deployment, so `gatewayFee.available=false` is returned — the BFF/UI
 * then report "Profit not fully calculated" instead of inventing an expense.
 */

const GATEWAY_FEE_TYPES = ['GATEWAY_FEE', 'GATEWAY_FEE_EXPENSE', 'PAYMENT_GATEWAY_FEE'];

// @desc    Captured customer collections + gateway-fee expense, date-scoped.
// @route   GET /api/payments/admin/finance-collections
// @access  Private/Admin (finance:revenue_view)
export const getFinanceCollections = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const tz = String(req.query.tz || 'Asia/Kolkata');
    const fromStr = String(req.query.from || '').trim();
    const toStr = String(req.query.to || '').trim();

    const bounds: any[] = [];
    if (fromStr) bounds.push(new Date(fromStr));
    if (toStr) bounds.push(new Date(toStr));

    // Captured-collections window: $1=from, $2=to (bounds only).
    let capturedClause = '';
    {
      let c = 1;
      if (fromStr) capturedClause += ` AND updated_at >= $${c++}`;
      if (toStr) capturedClause += ` AND updated_at < $${c++}`;
    }

    // Captured collections (customer payments that actually landed).
    const capturedRes = await db.query(
      `SELECT
         COUNT(*)::int                                  AS captured_count,
         COALESCE(SUM(amount), 0)::text                 AS captured_amount
       FROM payment.payments
       WHERE payment_status = 'Captured' ${capturedClause}`,
      bounds
    );

    // Monthly captured series on the capture basis: $1=tz, then from/to.
    let monthlyClause = '';
    {
      let c = 2;
      if (fromStr) monthlyClause += ` AND updated_at >= $${c++}`;
      if (toStr) monthlyClause += ` AND updated_at < $${c++}`;
    }
    const monthlyRes = await db.query(
      `SELECT to_char(date_trunc('month', updated_at AT TIME ZONE $1), 'YYYY-MM') AS month,
              COUNT(*)::int                             AS captured_count,
              COALESCE(SUM(amount), 0)::text            AS captured_amount
       FROM payment.payments
       WHERE payment_status = 'Captured' ${monthlyClause}
       GROUP BY 1 ORDER BY 1 ASC`,
      [tz, ...bounds]
    );

    // Gateway-fee expense, windowed on adjustment creation. Availability is a
    // dataset-wide probe (does the source exist at all), not just this window,
    // so an empty window is distinguished from an unrecorded expense type.
    const gwParams: any[] = [GATEWAY_FEE_TYPES];
    let gwWindow = '';
    if (fromStr) { gwParams.push(new Date(fromStr)); gwWindow += ` AND created_at >= $${gwParams.length}`; }
    if (toStr) { gwParams.push(new Date(toStr)); gwWindow += ` AND created_at < $${gwParams.length}`; }

    const [gatewayRes, gwSourceRes] = await Promise.all([
      db.query(
        `SELECT COALESCE(SUM(amount), 0)::text AS gateway_fee
         FROM payment.financial_adjustments
         WHERE adjustment_type = ANY($1::text[]) ${gwWindow}`,
        gwParams
      ),
      db.query(
        `SELECT 1 AS exists FROM payment.financial_adjustments
         WHERE adjustment_type = ANY($1::text[]) LIMIT 1`,
        [GATEWAY_FEE_TYPES]
      ),
    ]);

    const cap = capturedRes.rows[0] || {};
    const gw = gatewayRes.rows[0] || {};
    const gatewayRecorded = (gwSourceRes.rows?.length || 0) > 0;

    res.json({
      success: true,
      data: {
        dateBasis: { captured: 'payment_capture_ts(updated_at_proxy)', gatewayFee: 'adjustment_created_ts' },
        timezone: tz,
        capturedCollections: {
          count: Number(cap.captured_count || 0),
          amount: cap.captured_amount || '0.00',
        },
        monthly: monthlyRes.rows.map((m: any) => ({
          month: m.month,
          count: Number(m.captured_count || 0),
          amount: m.captured_amount,
        })),
        gatewayFeeExpense: {
          amount: gatewayRecorded ? (gw.gateway_fee || '0.00') : null,
          available: gatewayRecorded,
          note: gatewayRecorded
            ? 'Recognized gateway-fee expense from financial_adjustments.'
            : 'No gateway-fee expense records exist; profit cannot be fully calculated.',
        },
      },
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Per-booking CAPTURE state, batched, reading ONLY payment.payments (payment-
 * service owns captures). The admin BFF merges this onto booking-service
 * transaction rows by booking id — a booking-service SQL join to payment.*
 * would violate ownership (Correction B), so the composition lives here.
 * Capture is detected across ALL attempts (EXISTS), not just the latest row.
 */
// @route   GET /api/payments/admin/finance-capture-state?ids=<csv>
// @access  Private/Admin (finance:transactions_view)
export const getFinanceCaptureState = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const ids = String(req.query.ids || '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 500);
    if (ids.length === 0) {
      res.json({ success: true, data: { byBookingId: {} } });
      return;
    }
    const r = await db.query(
      `SELECT p.booking_id::text AS booking_id,
              BOOL_OR(p.payment_status = 'Captured')                        AS captured,
              MAX(p.amount) FILTER (WHERE p.payment_status = 'Captured')::text AS captured_amount,
              MAX(p.updated_at) FILTER (WHERE p.payment_status = 'Captured')   AS captured_at,
              (ARRAY_AGG(p.payment_method ORDER BY p.updated_at DESC) FILTER (WHERE p.payment_status = 'Captured'))[1] AS payment_method
       FROM payment.payments p
       WHERE p.booking_id = ANY($1::uuid[])
       GROUP BY p.booking_id`,
      [ids]
    );
    const byBookingId: Record<string, any> = {};
    for (const row of r.rows) {
      byBookingId[String(row.booking_id)] = {
        captured: !!row.captured,
        capturedAmount: row.captured_amount ?? null,
        capturedAt: row.captured_at ? new Date(row.captured_at).toISOString() : null,
        paymentMethod: row.payment_method ?? null,
      };
    }
    res.json({ success: true, data: { byBookingId } });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
};

import { Response } from 'express';
import { AuthRequest } from '../../middleware/authMiddleware';
import { mapBookingRow } from '../../repositories/bookingRepository';
import { getDb } from '../../config/db';
import { OPEN_PAYMENT_STATUSES, sqlPaymentStatusList } from '@bharatclap/shared';

/**
 * Admin "Booking Payments" report — read-only, booking-centric.
 *
 * One row per booking with its payment method and whether the COMPANY has
 * collected the money. Settled = company collection completed (online captured
 * / COD remitted by the provider); this is intentionally distinct from the
 * provider *payout* lifecycle, which is out of scope here.
 *
 * Authoritative sources (verified against schema, no migration):
 *   - booking.bookings          : payment_method ('cod'|'online'), status, payable_amount
 *   - payment.payments          : online capture (payment_status = 'Captured', any attempt)
 *   - provider.provider_settlements (exactly one row per booking, ux_settlement_booking)
 *       payment_type IN ('online','cod','provider_upi'); status cod_pending / cod_settled;
 *       cod_due_amount (owed to platform) and cod_offset_amount (already netted at payout).
 *
 * `settlement_status` on booking.bookings is NOT used (only ever 'Not Created'/'Created').
 *
 * P0 decision: COD outstanding = cod_due_amount - cod_offset_amount. cod_offset_amount's
 * own comment ("netted against outstanding COD dues at payout ... effective transfer =
 * net_payable_amount - cod_offset_amount") proves the offset portion was already recovered
 * through payout netting, so counting raw cod_due_amount would double-report it as owed.
 * All tolerance math is done in integer paise to avoid float drift.
 */

export type PaymentState =
  | 'settled'
  | 'awaiting_collection' // COD, service not yet completed — money not yet owed (NOT overdue)
  | 'awaiting_payment'    // online, payment not captured — delinquent
  | 'awaiting_remit'      // COD, service completed, provider has not remitted — delinquent
  | 'void';               // cancelled / expired / rejected — excluded from the ledger

const TOLERANCE_PAISE = 100; // ₹1 reconciliation tolerance, in paise

/**
 * Pure classifier. Mirrors the SQL CASE below exactly and is used to VERIFY the
 * SQL-derived `state` on every returned row (a mismatch logs a MISCLASSIFICATION
 * warning rather than trusting one path over the other).
 */
export function deriveSettlementState(row: any, tolerancePaise = TOLERANCE_PAISE): PaymentState {
  const status = String(row?.status || '').toLowerCase();
  if (status === 'cancelled' || status === 'expired' || status === 'rejected') return 'void';

  const method = String(row?.payment_method || '').toLowerCase();
  if (method === 'online') {
    return row?.has_capture ? 'settled' : 'awaiting_payment';
  }
  // COD (and any non-online) path
  if (row?.settlement_status === 'cod_settled') return 'settled';
  if (row?.cod_paise != null && Number(row.cod_paise) <= tolerancePaise) return 'settled';
  return status === 'completed' || status === 'service_completed' ? 'awaiting_remit' : 'awaiting_collection';
}

// Maps the settlement query filter to the set of states it selects.
function settlementStateFilter(settlement: string): string {
  switch (settlement) {
    case 'outstanding':
      return `c.state IN ('awaiting_remit','awaiting_payment')`;
    case 'settled':
      return `c.state = 'settled'`;
    case 'awaiting_collection':
      return `c.state = 'awaiting_collection'`;
    case 'all':
    default:
      return `c.state <> 'void'`;
  }
}

/**
 * The shared classified CTE. `base` carries every column mapBookingRow consumes
 * (same joins as GET /bookings) PLUS the settlement/capture inputs; `classified`
 * adds the single SQL `state` that filtering, aggregation and pagination all key
 * off — so a LIMIT is a true page, not a JS-filtered subset.
 */
function buildClassifiedCte(methodCond: string, searchCond: string): string {
  return `
    WITH base AS (
      SELECT b.*,
             u.name  AS customer_name, u.phone AS customer_phone, u.email AS customer_email,
             p.name  AS provider_name, p.phone AS provider_phone,
             ss.subservice_name, ss.base_price AS subservice_base_price, ss.duration AS subservice_duration,
             srv.service_name, cat.name AS category_name,
             addr.address_line_1 AS address_line1, addr.address_line_2 AS address_line2,
             addr.house_no_building, addr.area_locality, addr.city, addr.state, addr.pincode, addr.landmark,
             addr.latitude, addr.longitude,
             sh.id AS slot_hold_id, sh.status AS slot_hold_status, sh.provider_id AS slot_hold_provider_id,
             sh.slot_date AS slot_hold_date, sh.slot AS slot_hold_slot, sh.expires_at AS slot_hold_expires_at,
             sh.released_at AS slot_hold_released_at,
             EXISTS (SELECT 1 FROM payment.payments pay
                     WHERE pay.booking_id = b.id AND pay.payment_status IN (${sqlPaymentStatusList(OPEN_PAYMENT_STATUSES)})) AS payment_attempt_open,
             -- online capture: ANY successful capture across all attempts, not the latest row
             EXISTS (SELECT 1 FROM payment.payments cap
                     WHERE cap.booking_id = b.id AND cap.payment_status = 'Captured') AS has_capture,
             sm.status AS settlement_status,
             -- COD receivable still owed to the platform, in integer paise (NULL when no settlement row)
             CASE WHEN sm.id IS NULL THEN NULL
                  ELSE ROUND(COALESCE(sm.cod_due_amount,0) * 100) - ROUND(COALESCE(sm.cod_offset_amount,0) * 100)
             END AS cod_paise
      FROM booking.bookings b
      LEFT JOIN auth.users u ON u.id = b.user_id
      LEFT JOIN auth.users p ON p.id = b.provider_id
      LEFT JOIN catalog.subservices ss ON ss.id = b.subservice_id
      LEFT JOIN catalog.services srv ON srv.id = ss.service_id
      LEFT JOIN catalog.categories cat ON cat.id = srv.category_id
      LEFT JOIN auth.addresses addr ON addr.id = b.address_id
      LEFT JOIN booking.slot_holds sh ON sh.booking_id = b.id AND sh.status IN ('HELD','BOOKED')
      LEFT JOIN LATERAL (
        SELECT s.id, s.status, s.cod_due_amount, s.cod_offset_amount
        FROM provider.provider_settlements s
        WHERE s.booking_id = b.id
          AND s.payment_type = (CASE WHEN lower(b.payment_method) = 'online' THEN 'online' ELSE 'cod' END)
        ORDER BY s.created_at DESC LIMIT 1
      ) sm ON TRUE
      WHERE b.deleted_at IS NULL ${methodCond} ${searchCond}
    ),
    classified AS (
      SELECT base.*,
             CASE
               WHEN lower(base.status) IN ('cancelled','expired','rejected') THEN 'void'
               WHEN lower(base.payment_method) = 'online' AND base.has_capture THEN 'settled'
               WHEN lower(base.payment_method) = 'online' THEN 'awaiting_payment'
               WHEN base.settlement_status = 'cod_settled' THEN 'settled'
               WHEN base.cod_paise IS NOT NULL AND base.cod_paise <= ${TOLERANCE_PAISE} THEN 'settled'
               WHEN lower(base.status) IN ('completed','service_completed') THEN 'awaiting_remit'
               ELSE 'awaiting_collection'
             END AS state
      FROM base
    )`;
}

// @desc    Booking-centric payment / settlement overview (Admin)
// @route   GET /api/bookings/admin/payment-overview
// @access  Private/Admin (payments:view)
export const getAdminBookingPayments = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
    const method = String(req.query.method || 'all').toLowerCase();
    const settlement = String(req.query.settlement || 'all').toLowerCase();
    const search = String(req.query.search || '').trim();

    // Parameterize method + search; reuse the same `values` array for both the
    // page and stats queries (they share identical scope predicates).
    const values: any[] = [];
    let methodCond = '';
    if (method === 'cod' || method === 'online') {
      values.push(method);
      methodCond = `AND lower(b.payment_method) = $${values.length}`;
    }
    let searchCond = '';
    if (search) {
      values.push(`%${search}%`);
      const i = values.length;
      searchCond = `AND (b.booking_id ILIKE $${i} OR u.name ILIKE $${i} OR u.phone ILIKE $${i})`;
    }

    const classified = buildClassifiedCte(methodCond, searchCond);

    // ---- Stats: complete census over the method+search scope, ignoring the
    // settlement filter and pagination, so tiles never move when you toggle the
    // table filter. Same classified CTE ⇒ identical classification logic. ----
    const statsRes = await db.query(
      `${classified}
       SELECT
         COUNT(*) FILTER (WHERE state <> 'void')::int AS total,
         COUNT(*) FILTER (WHERE lower(payment_method) = 'cod'    AND state <> 'void')::int AS "codCount",
         COUNT(*) FILTER (WHERE lower(payment_method) = 'online' AND state <> 'void')::int AS "onlineCount",
         COUNT(*) FILTER (WHERE state = 'awaiting_collection')::int AS "awaitingCollectionCount",
         COUNT(*) FILTER (WHERE state = 'awaiting_remit')::int      AS "awaitingRemitCount",
         COUNT(*) FILTER (WHERE state = 'awaiting_payment')::int    AS "onlinePendingCount",
         COUNT(*) FILTER (WHERE state = 'settled')::int             AS "settledCount",
         COALESCE(SUM(payable_amount) FILTER (WHERE state = 'awaiting_payment'), 0)::float AS "onlineOutstandingAmount",
         COALESCE(SUM(cod_paise / 100.0) FILTER (WHERE state = 'awaiting_remit'), 0)::float AS "codOutstandingAmount",
         COALESCE(SUM(payable_amount) FILTER (WHERE state = 'settled'), 0)::float AS "settledAmount"
       FROM classified`,
      values
    );
    const s = statsRes.rows[0] || {};
    const stats = {
      total: s.total || 0,
      codCount: s.codCount || 0,
      onlineCount: s.onlineCount || 0,
      awaitingCollectionCount: s.awaitingCollectionCount || 0,
      awaitingRemitCount: s.awaitingRemitCount || 0,
      onlinePendingCount: s.onlinePendingCount || 0,
      settledCount: s.settledCount || 0,
      outstandingCount: (s.awaitingRemitCount || 0) + (s.onlinePendingCount || 0),
      codOutstandingAmount: Number((s.codOutstandingAmount || 0).toFixed(2)),
      onlineOutstandingAmount: Number((s.onlineOutstandingAmount || 0).toFixed(2)),
      outstandingAmount: Number((((s.codOutstandingAmount || 0) + (s.onlineOutstandingAmount || 0)).toFixed(2))),
      settledAmount: Number((s.settledAmount || 0).toFixed(2)),
    };

    // ---- Row set: apply the settlement filter + stable ordering on the SQL state. ----
    const stateFilter = settlementStateFilter(settlement);
    const countValues = [...values];
    const totalRes = await db.query(
      `${classified} SELECT COUNT(*)::int AS n FROM classified c WHERE ${stateFilter}`,
      countValues
    );
    const totalRows = totalRes.rows[0]?.n || 0;

    const pageValues = [...values, limit, (page - 1) * limit];
    const dataRes = await db.query(
      `${classified}
       SELECT c.* FROM classified c
       WHERE ${stateFilter}
       ORDER BY c.created_at DESC, c.id DESC
       LIMIT $${pageValues.length - 1} OFFSET $${pageValues.length}`,
      pageValues
    );

    // Verify each SQL-derived state with the JS classifier (guard CASE/JS drift),
    // then map to the exact object the BookingDetails drawer consumes.
    const data = dataRes.rows.map((row: any) => {
      const jsState = deriveSettlementState(row);
      if (jsState !== row.state) {
        console.warn('[BOOKING-PAYMENTS] MISCLASSIFICATION', {
          booking_id: row.booking_id, sql: row.state, js: jsState,
        });
      }
      const entity: any = mapBookingRow(row);
      entity.payment_method = String(row.payment_method || '').toLowerCase();
      entity.payment_state = row.state;
      entity.paymentState = row.state;
      entity.settlement_status = row.settlement_status;
      entity.cod_outstanding_paise = row.cod_paise;
      entity.has_captured_payment = row.has_capture;
      return entity;
    });

    res.json({ data, stats, totalRows, page, limit, pages: Math.ceil(totalRows / limit) });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

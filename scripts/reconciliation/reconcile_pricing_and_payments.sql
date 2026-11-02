-- scripts/reconciliation/reconcile_pricing_and_payments.sql
-- Non-circular reconciliation queries with clean foreign key joins and legacy differentiation

-- ── 0. Backfill Step: Link historical quotes to bookings via quote_id ──
UPDATE booking.pricing_quotes pq
SET booking_id = b.id,
    consumed_at = COALESCE(pq.consumed_at, b.created_at)
FROM booking.bookings b
WHERE b.quote_id IS NOT NULL 
  AND (pq.id::text = b.quote_id OR pq.quote_id = b.quote_id)
  AND pq.booking_id IS NULL;

-- ── 1. Query 1: Payment vs Booking Reconciliation (Clean FK join: p.booking_id = b.id) ──
-- Both amounts are in Rupees (NUMERIC(12,2))
SELECT
    b.id AS booking_id,
    b.booking_id AS display_id,
    b.status AS booking_status,
    b.payment_status AS booking_payment_status,
    ROUND(b.payable_amount, 2) AS booking_payable_rupees,
    p.id AS payment_id,
    p.payment_status AS payment_record_status,
    ROUND(p.amount, 2) AS payment_amount_rupees,
    ROUND(b.payable_amount - COALESCE(p.amount, 0), 2) AS discrepancy_rupees,
    p.razorpay_payment_id,
    p.razorpay_order_id,
    b.created_at
FROM booking.bookings b
LEFT JOIN payment.payments p ON p.booking_id = b.id
WHERE b.payment_status IN ('paid', 'completed')
  AND (p.id IS NULL OR ROUND(p.amount, 2) != ROUND(b.payable_amount, 2))
ORDER BY b.created_at DESC;

-- ── 2. Query 2: Full Pricing Audit (Quoted Bookings vs Legacy Bookings) ──
-- Discloses true discrepancies without treating missing historical quotes as false positives
SELECT
    b.id AS booking_id,
    b.booking_id AS display_id,
    b.quote_id,
    CASE WHEN b.quote_id IS NOT NULL THEN 'QUOTED' ELSE 'LEGACY' END AS booking_pricing_mode,
    ROUND(b.service_price, 2) AS booking_service_price,
    ROUND(b.payable_amount, 2) AS booking_payable_amount,
    CASE 
        WHEN b.quote_id IS NOT NULL THEN ROUND(pq.final_amount, 2)
        ELSE ROUND(cs.base_price, 2)
    END AS expected_authoritative_price,
    CASE 
        WHEN b.quote_id IS NOT NULL THEN ROUND(b.service_price - pq.final_amount, 2)
        ELSE ROUND(b.service_price - cs.base_price, 2)
    END AS price_delta_rupees,
    cs.subservice_name,
    b.created_at
FROM booking.bookings b
LEFT JOIN booking.pricing_quotes pq ON (pq.quote_id = b.quote_id OR pq.booking_id = b.id)
LEFT JOIN catalog.subservices cs ON cs.id = b.subservice_id
WHERE (
    -- Quoted bookings where quote is missing or price deviates
    (b.quote_id IS NOT NULL AND (pq.id IS NULL OR ROUND(b.service_price, 2) != ROUND(pq.final_amount, 2)))
    OR
    -- Legacy bookings where client price deviates from catalog base price
    (b.quote_id IS NULL AND cs.base_price IS NOT NULL AND ROUND(b.service_price, 2) != ROUND(cs.base_price, 2))
)
ORDER BY b.created_at DESC;

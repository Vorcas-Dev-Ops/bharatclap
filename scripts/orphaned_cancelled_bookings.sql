-- orphaned_cancelled_bookings.sql
--
-- READ-ONLY diagnostic query (BOOK-01/BOOK-02 verification, task 5).
--
-- Finds bookings that were cancelled or rejected AND had been paid, but
-- have NO refund evaluation queued (booking.refund_evaluation_outbox) and
-- NO refund row created (payment.refunds).
--
-- These are bookings where a refund SHOULD have been triggered but was not —
-- either because the cancel happened before the outbox was introduced, or
-- because the outbox poller failed to deliver.
--
-- THIS QUERY DOES NOT MODIFY DATA. Run it, review the results, and decide
-- whether to manually enqueue refund evaluations for any rows returned.
--
-- Columns:
--   booking_id        – internal UUID
--   booking_ref       – human-readable booking reference (e.g. 'BK-...')
--   status            – 'cancelled' or 'rejected'
--   payment_status    – 'paid' or 'completed'
--   payable_amount    – amount the customer paid
--   cancelled_by      – 'customer', 'provider', or 'admin'
--   cancelled_at      – when the cancellation happened
--   created_at        – when the booking was created
--   refund_outbox     – TRUE if a row exists in refund_evaluation_outbox
--   refund_row        – TRUE if a row exists in payment.refunds

BEGIN;

-- Ensure this transaction is read-only (belt-and-braces)
SET TRANSACTION READ ONLY;

WITH paid_terminal AS (
    -- Bookings in a terminal cancel/reject state that were paid
    SELECT
        b.id            AS booking_id,
        b.booking_id    AS booking_ref,
        b.status,
        b.payment_status,
        b.payable_amount,
        b.cancelled_by,
        b.cancelled_at,
        b.created_at
    FROM booking.bookings b
    WHERE b.status IN ('cancelled', 'rejected')
      AND b.payment_status IN ('paid', 'completed')
),
outbox_check AS (
    -- Check if a refund evaluation was queued for each booking
    SELECT
        pt.booking_id,
        EXISTS (
            SELECT 1
            FROM booking.refund_evaluation_outbox o
            WHERE o.booking_id = pt.booking_id
        ) AS refund_outbox
    FROM paid_terminal pt
),
refund_check AS (
    -- Check if a refund row was actually created
    SELECT
        pt.booking_id,
        EXISTS (
            SELECT 1
            FROM payment.refunds r
            WHERE r.booking_id = pt.booking_id
        ) AS refund_row
    FROM paid_terminal pt
)
SELECT
    pt.booking_id,
    pt.booking_ref,
    pt.status,
    pt.payment_status,
    pt.payable_amount,
    pt.cancelled_by,
    pt.cancelled_at,
    pt.created_at,
    oc.refund_outbox,
    rc.refund_row
FROM paid_terminal pt
JOIN outbox_check oc ON oc.booking_id = pt.booking_id
JOIN refund_check rc ON rc.booking_id = pt.booking_id
WHERE NOT oc.refund_outbox    -- no outbox row
  AND NOT rc.refund_row       -- no refund row
ORDER BY pt.cancelled_at DESC NULLS LAST, pt.created_at DESC;

COMMIT;

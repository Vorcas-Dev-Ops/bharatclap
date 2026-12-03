-- 052_booking_order_description.sql
-- Admin-authored "Order Description" per booking.
--
-- The text is written only by an admin (admin panel → Booking Details) and is
-- read by the customer app booking details screen, replacing the previously
-- hard-coded description text in the mobile app.

ALTER TABLE booking.bookings
    ADD COLUMN IF NOT EXISTS order_description            TEXT,
    ADD COLUMN IF NOT EXISTS order_description_updated_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS order_description_updated_by UUID;

COMMENT ON COLUMN booking.bookings.order_description IS
    'Admin-authored description of the work/order, shown to the customer in the app.';

COMMENT ON COLUMN booking.bookings.order_description_updated_at IS
    'When an admin last set/cleared order_description.';

COMMENT ON COLUMN booking.bookings.order_description_updated_by IS
    'Admin user who last set/cleared order_description.';

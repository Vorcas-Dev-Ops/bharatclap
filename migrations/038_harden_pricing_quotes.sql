-- 038_harden_pricing_quotes.sql
-- BharatClap Migration — Step 0: Harden pricing quotes for zero-trust confirmation
-- Adds consumption tracking, booking link, and non-blocking foreign key

ALTER TABLE booking.pricing_quotes
    ADD COLUMN IF NOT EXISTS consumed_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS booking_id UUID;

-- Add foreign key NOT VALID to prevent locking booking.bookings on production
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'fk_pricing_quotes_booking'
    ) THEN
        ALTER TABLE booking.pricing_quotes
            ADD CONSTRAINT fk_pricing_quotes_booking
            FOREIGN KEY (booking_id) REFERENCES booking.bookings(id)
            NOT VALID;
    END IF;
END $$;

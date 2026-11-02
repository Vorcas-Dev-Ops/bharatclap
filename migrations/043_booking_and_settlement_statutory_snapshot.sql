-- 043_booking_and_settlement_statutory_snapshot.sql
-- BharatClap Migration — Statutory Booking Snapshot & Settlement Breakdown (Section 9(5) ECO & 194-O Compliance)

-- ── 1. Enrich booking.booking_financial_snapshots (IMMUTABLE SNAPSHOT) ───────────
ALTER TABLE booking.booking_financial_snapshots
    ADD COLUMN IF NOT EXISTS service_gst_rate_pct   NUMERIC(5,2) DEFAULT 5.00,
    ADD COLUMN IF NOT EXISTS service_gst_amount     NUMERIC(12,2) DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS platform_fee_base      NUMERIC(12,2) DEFAULT 41.53,
    ADD COLUMN IF NOT EXISTS platform_fee_gst       NUMERIC(12,2) DEFAULT 7.47,
    ADD COLUMN IF NOT EXISTS platform_fee_rule_version INTEGER DEFAULT 1,
    ADD COLUMN IF NOT EXISTS commission_pct         NUMERIC(5,2) DEFAULT 15.00,
    ADD COLUMN IF NOT EXISTS tax_regime             VARCHAR(30) DEFAULT 'SECTION_9_5_ECO',
    ADD COLUMN IF NOT EXISTS provider_pan_verified  BOOLEAN DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS provider_pan_status    VARCHAR(20) DEFAULT 'unverified',
    ADD COLUMN IF NOT EXISTS cod_due_amount         NUMERIC(12,2) DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS provider_net_amount    NUMERIC(12,2) DEFAULT 0.00;

-- ── 2. Enrich provider.provider_settlements ──────────────────────────────────────
ALTER TABLE provider.provider_settlements
    ADD COLUMN IF NOT EXISTS service_gst_amount     NUMERIC(12,2) DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS platform_fee_base      NUMERIC(12,2) DEFAULT 41.53,
    ADD COLUMN IF NOT EXISTS platform_fee_gst       NUMERIC(12,2) DEFAULT 7.47,
    ADD COLUMN IF NOT EXISTS customer_total_amount  NUMERIC(12,2) DEFAULT 0.00;

COMMENT ON COLUMN booking.booking_financial_snapshots.service_gst_amount IS '5% GST for Section 9(5) ECO categories';
COMMENT ON COLUMN booking.booking_financial_snapshots.platform_fee_base IS 'Platform fee base (round(fee_incl / 1.18, 2))';
COMMENT ON COLUMN booking.booking_financial_snapshots.platform_fee_gst IS '18% GST on platform fee';
COMMENT ON COLUMN provider.provider_settlements.cod_due_amount IS 'Total owed to platform on COD: commission + svc_gst + fee_incl + tds + tcs';

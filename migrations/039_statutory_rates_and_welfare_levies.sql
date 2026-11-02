-- 039_statutory_rates_and_welfare_levies.sql
-- BharatClap Migration — Statutory Tax Rates (194-O, 52-TCS), Gig Worker Welfare Levies, and Tax Profiles

-- ── 1. catalog.subservices (Enforce tax_regime NOT NULL, No Default Sentinel) ──
ALTER TABLE catalog.subservices 
    ADD COLUMN IF NOT EXISTS tax_regime VARCHAR(30);

-- Backfill existing services accurately based on notified statutory categories
UPDATE catalog.subservices
SET tax_regime = CASE 
    WHEN LOWER(subservice_name) LIKE '%plumb%' 
      OR LOWER(subservice_name) LIKE '%carpent%' 
      OR LOWER(subservice_name) LIKE '%clean%' THEN 'SECTION_9_5_ECO'
    ELSE 'STANDARD_TCS'
END
WHERE tax_regime IS NULL;

ALTER TABLE catalog.subservices 
    ALTER COLUMN tax_regime SET NOT NULL,
    DROP CONSTRAINT IF EXISTS subservices_tax_regime_check,
    ADD CONSTRAINT subservices_tax_regime_check CHECK (tax_regime IN ('SECTION_9_5_ECO', 'STANDARD_TCS', 'EXEMPT'));

-- ── 2. accounting.statutory_tax_rules (Statutory Withholding Rates with Effective Dates) ──
CREATE TABLE IF NOT EXISTS accounting.statutory_tax_rules (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    section                 VARCHAR(20) NOT NULL CHECK (section IN ('194_O', '52_TCS')),
    standard_rate_pct       NUMERIC(5,3) NOT NULL,              -- 0.100 for 194-O, 0.500 for 52-TCS
    no_pan_rate_pct         NUMERIC(5,3),                       -- 5.000 for 194-O without PAN
    annual_threshold_amount NUMERIC(12,2) DEFAULT 0,           -- ₹5,00,000 threshold for Section 194-O
    effective_range         TSTZRANGE NOT NULL DEFAULT tstzrange(NOW(), NULL, '[)'),
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO accounting.statutory_tax_rules (section, standard_rate_pct, no_pan_rate_pct, annual_threshold_amount, effective_range)
VALUES
    ('194_O', 0.100, 5.000, 500000.00, tstzrange('2024-10-01 00:00:00+05:30', NULL, '[)')),
    ('52_TCS', 0.500, NULL, 0.00, tstzrange('2024-07-10 00:00:00+05:30', NULL, '[)'))
ON CONFLICT DO NOTHING;

-- ── 3. accounting.gig_welfare_levy_rules (State Welfare Levies - Platform Expense) ──
CREATE TABLE IF NOT EXISTS accounting.gig_welfare_levy_rules (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    state                   VARCHAR(10) NOT NULL,               -- 'KA'
    activity_type           VARCHAR(50) NOT NULL,               -- 'professional_services'
    rate_percentage         NUMERIC(5,3) NOT NULL,              -- 1.000
    cap_amount_per_payout   NUMERIC(12,2) DEFAULT 1.50,         -- Capped at ₹1.50 per payout
    effective_range         TSTZRANGE NOT NULL DEFAULT tstzrange(NOW(), NULL, '[)'),
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO accounting.gig_welfare_levy_rules (state, activity_type, rate_percentage, cap_amount_per_payout, effective_range)
VALUES
    ('KA', 'professional_services', 1.000, 1.50, tstzrange('2026-07-05 00:00:00+05:30', NULL, '[)'))
ON CONFLICT DO NOTHING;

-- Seed double-entry chart of accounts for platform welfare expense & liability
INSERT INTO accounting.chart_of_accounts (code, name, account_type, currency) VALUES
    ('GIG_WELFARE_LEVY_EXPENSE', 'Gig Worker Welfare Levy Expense', 'expense', 'INR'),
    ('GIG_WELFARE_LEVY_PAYABLE', 'Gig Worker Welfare Levy Payable', 'liability', 'INR')
ON CONFLICT (code) DO NOTHING;

-- ── 4. Provider Tax Attributes & Financial Year Sales Tracking ─────────────
ALTER TABLE provider.providers
    ADD COLUMN IF NOT EXISTS pan_number TEXT,
    ADD COLUMN IF NOT EXISTS pan_verified BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS is_gst_registered BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS gstin TEXT,
    ADD COLUMN IF NOT EXISTS manual_dispatch_grace_until TIMESTAMPTZ; -- For time-bounded COD grace override

CREATE TABLE IF NOT EXISTS provider.provider_financial_year_sales (
    provider_id             UUID NOT NULL REFERENCES provider.providers(id) ON DELETE CASCADE,
    financial_year          VARCHAR(10) NOT NULL,               -- e.g. '2026-27'
    gross_sales             NUMERIC(12,2) NOT NULL DEFAULT 0,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (provider_id, financial_year)
);

-- ── 5. provider.provider_settlements Lifecycle Hardening ───────────────────
ALTER TABLE provider.provider_settlements
    DROP CONSTRAINT IF EXISTS provider_settlements_status_check;

ALTER TABLE provider.provider_settlements
    ADD CONSTRAINT provider_settlements_status_check CHECK (status IN (
        'pending_hold',
        'ready_for_payout',
        'processing',
        'paid',
        'failed',
        'reversed',
        'disputed_on_hold',
        'held_by_admin',
        'cod_pending',
        'cod_settled',
        'cancelled'
    ));

ALTER TABLE provider.provider_settlements
    ADD COLUMN IF NOT EXISTS statutory_rate_snapshot JSONB,
    ADD COLUMN IF NOT EXISTS levy_snapshot JSONB;

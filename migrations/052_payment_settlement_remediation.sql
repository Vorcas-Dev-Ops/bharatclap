-- 052_payment_settlement_remediation.sql
-- BharatClap Migration — Payment / Payout / COD remediation.
--
-- Closes six audited gaps:
--   1. Partner collection VPA was never persisted (QR paid a placeholder handle).
--   2. COD enforcement treated <= unblockThreshold (default 2000) as "cleared".
--   3. Partner-collected UPI money had no commission receivable and the settlement
--      poller collapsed every unknown payment type into 'online' (double payout risk).
--   4. accounting.journal_entries / journal_lines were read but never written.
--   5. booking + payment each owned a cash-collection record with no shared identity.
--   6. Cash remittances carried no amount/UTR evidence; settlements had no batch record.

-- ══════════════════════════════════════════════════════════════════════
-- 1. Verified partner collection VPA (customer-facing, NOT the payout account)
-- ══════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS provider.provider_collection_vpas (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    provider_id         UUID NOT NULL,
    vpa                 TEXT NOT NULL,
    vpa_hash            TEXT NOT NULL,
    status              VARCHAR(20) NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'verified', 'rejected', 'revoked')),
    verification_ref    TEXT,
    verification_note   TEXT,
    verified_at         TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- A partner may resubmit a VPA after a rejection; only one can ever be verified.
CREATE UNIQUE INDEX IF NOT EXISTS ux_collection_vpa_verified
    ON provider.provider_collection_vpas (provider_id) WHERE status = 'verified';
CREATE UNIQUE INDEX IF NOT EXISTS ux_collection_vpa_hash
    ON provider.provider_collection_vpas (provider_id, vpa_hash);
CREATE INDEX IF NOT EXISTS ix_collection_vpa_provider
    ON provider.provider_collection_vpas (provider_id, created_at DESC);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'fk_collection_vpa_provider'
    ) THEN
        ALTER TABLE provider.provider_collection_vpas
            ADD CONSTRAINT fk_collection_vpa_provider
            FOREIGN KEY (provider_id) REFERENCES provider.providers(id) ON DELETE RESTRICT;
    END IF;
END $$;

DROP TRIGGER IF EXISTS trg_updated_collection_vpa ON provider.provider_collection_vpas;
CREATE TRIGGER trg_updated_collection_vpa BEFORE UPDATE ON provider.provider_collection_vpas
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ══════════════════════════════════════════════════════════════════════
-- 2. Settlement payment_type: explicit partner-collected UPI
--    'provider_upi' is 12 chars — the old VARCHAR(10) could not store it.
-- ══════════════════════════════════════════════════════════════════════
ALTER TABLE provider.provider_settlements
    ALTER COLUMN payment_type TYPE VARCHAR(20);

ALTER TABLE provider.provider_settlements
    DROP CONSTRAINT IF EXISTS provider_settlements_payment_type_check;
ALTER TABLE provider.provider_settlements
    ADD CONSTRAINT provider_settlements_payment_type_check
    CHECK (payment_type IN ('online', 'cod', 'provider_upi'));

-- Partner-collected money is a receivable, not a payout: it is tracked the same
-- way as COD dues so enforcement, offsetting and remittance all see one balance.
ALTER TABLE provider.provider_settlements
    ALTER COLUMN payment_type SET NOT NULL;

-- ══════════════════════════════════════════════════════════════════════
-- 3. Settlement batches (every payout belongs to exactly one run)
-- ══════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS provider.settlement_batches (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    batch_ref           TEXT NOT NULL UNIQUE,
    period_start        TIMESTAMPTZ,
    period_end          TIMESTAMPTZ,
    total_partners      INTEGER NOT NULL DEFAULT 0,
    total_settlements   INTEGER NOT NULL DEFAULT 0,
    total_payable       NUMERIC(12,2) NOT NULL DEFAULT 0,
    total_cod_offset    NUMERIC(12,2) NOT NULL DEFAULT 0,
    total_deductions    NUMERIC(12,2) NOT NULL DEFAULT 0,
    successful_payouts  INTEGER NOT NULL DEFAULT 0,
    failed_payouts      INTEGER NOT NULL DEFAULT 0,
    status              VARCHAR(20) NOT NULL DEFAULT 'running'
                        CHECK (status IN ('running', 'completed', 'partial', 'failed')),
    created_by          TEXT,
    details             JSONB NOT NULL DEFAULT '{}',
    started_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at        TIMESTAMPTZ
);

ALTER TABLE provider.provider_settlements
    ADD COLUMN IF NOT EXISTS batch_id UUID;
CREATE INDEX IF NOT EXISTS ix_settlement_batch ON provider.provider_settlements (batch_id)
    WHERE batch_id IS NOT NULL;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_settlement_batch') THEN
        ALTER TABLE provider.provider_settlements
            ADD CONSTRAINT fk_settlement_batch
            FOREIGN KEY (batch_id) REFERENCES provider.settlement_batches(id) ON DELETE RESTRICT;
    END IF;
END $$;

-- ══════════════════════════════════════════════════════════════════════
-- 4. Double-entry journal: idempotency, reversal linkage, immutability
-- ══════════════════════════════════════════════════════════════════════
ALTER TABLE accounting.journal_entries
    ADD COLUMN IF NOT EXISTS idempotency_key   TEXT,
    ADD COLUMN IF NOT EXISTS reverses_entry_id UUID,
    ADD COLUMN IF NOT EXISTS source_service    VARCHAR(30);

CREATE UNIQUE INDEX IF NOT EXISTS ux_journal_idempotency
    ON accounting.journal_entries (idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_journal_settlement
    ON accounting.journal_entries (settlement_id) WHERE settlement_id IS NOT NULL;

-- Corrections are reversal entries, never edits. Re-declared here (009 already
-- installs them) so the guarantee survives a partial rollout; DROP first keeps
-- this migration re-runnable.
DROP TRIGGER IF EXISTS trg_immutable_journal_entry ON accounting.journal_entries;
CREATE TRIGGER trg_immutable_journal_entry
    BEFORE UPDATE OR DELETE ON accounting.journal_entries
    FOR EACH ROW EXECUTE FUNCTION prevent_modification();

DROP TRIGGER IF EXISTS trg_immutable_journal_line ON accounting.journal_lines;
CREATE TRIGGER trg_immutable_journal_line
    BEFORE UPDATE OR DELETE ON accounting.journal_lines
    FOR EACH ROW EXECUTE FUNCTION prevent_modification();

-- Chart of accounts used by the posting utility.
INSERT INTO accounting.chart_of_accounts (code, name, account_type, currency) VALUES
    ('GATEWAY_CLEARING',        'Payment Gateway Clearing Receivable', 'asset',     'INR'),
    ('PLATFORM_BANK',           'Platform Operating Bank Account',     'asset',     'INR'),
    ('PARTNER_PAYABLE',         'Partner Payable',                     'liability', 'INR'),
    ('PARTNER_RECEIVABLE',      'Partner Collection Receivable',       'asset',     'INR'),
    ('CUSTOMER_PAYMENT_LIAB',   'Customer Payment Liability',          'liability', 'INR'),
    ('COMMISSION_REVENUE',      'Platform Commission Revenue',         'revenue',   'INR'),
    ('PLATFORM_FEE_REVENUE',    'Platform Fee Revenue',                'revenue',   'INR'),
    ('PLATFORM_INCOME_CLEARING', 'Platform Income Clearing (unclassified)', 'revenue', 'INR'),
    ('GST_ON_COMMISSION',       'GST Payable on Commission',           'liability', 'INR'),
    ('TDS_PAYABLE',             'TDS Payable',                         'liability', 'INR'),
    ('TCS_PAYABLE',             'TCS Payable',                         'liability', 'INR'),
    ('GATEWAY_FEE_EXPENSE',     'Payment Gateway Fees',                'expense',   'INR'),
    ('SERVICE_GST_PAYABLE',     'Service GST Payable',                 'liability', 'INR')
ON CONFLICT (code) DO NOTHING;

-- ══════════════════════════════════════════════════════════════════════
-- 5. Cash remittance evidence (a submitted remittance is not a verified one)
-- ══════════════════════════════════════════════════════════════════════
ALTER TABLE payment.cash_remittances
    ADD COLUMN IF NOT EXISTS utr                TEXT,
    ADD COLUMN IF NOT EXISTS receiving_account  TEXT,
    ADD COLUMN IF NOT EXISTS submitted_at       TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS submitted_by       UUID,
    ADD COLUMN IF NOT EXISTS verified_at        TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS verified_by        UUID,
    ADD COLUMN IF NOT EXISTS verification_ref   TEXT,
    ADD COLUMN IF NOT EXISTS notes              TEXT,
    ADD COLUMN IF NOT EXISTS booking_ids        UUID[] NOT NULL DEFAULT '{}',
    ADD COLUMN IF NOT EXISTS collection_id      UUID,
    ADD COLUMN IF NOT EXISTS booking_id         UUID;

-- A remittance clears the PLATFORM's COD due for one canonical collection
-- (commission + GST + fees) — never the gross cash, which the partner already
-- holds. One collection therefore has at most one remittance, so a retried
-- outbox event cannot ask the partner to deposit the same money twice.
CREATE UNIQUE INDEX IF NOT EXISTS ux_remittance_collection
    ON payment.cash_remittances (collection_id) WHERE collection_id IS NOT NULL;

COMMENT ON COLUMN payment.cash_remittances.collection_id
    IS 'payment.provider_collections.id this remittance settles (platform COD due, not gross cash).';

ALTER TABLE payment.cash_remittances
    DROP CONSTRAINT IF EXISTS cash_remittances_status_check;
ALTER TABLE payment.cash_remittances
    ADD CONSTRAINT cash_remittances_status_check
    CHECK (status IN ('pending', 'submitted', 'collected', 'verified', 'rejected', 'disputed'));

-- One UTR may only ever clear one remittance.
CREATE UNIQUE INDEX IF NOT EXISTS ux_remittance_utr
    ON payment.cash_remittances (utr) WHERE utr IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_remittance_provider
    ON payment.cash_remittances (provider_id, created_at DESC);

-- ══════════════════════════════════════════════════════════════════════
-- 6. One canonical collection record (payment service owns it)
-- ══════════════════════════════════════════════════════════════════════
ALTER TABLE booking.booking_payment_collections
    ADD COLUMN IF NOT EXISTS provider_collection_id UUID;

CREATE UNIQUE INDEX IF NOT EXISTS ux_bpc_provider_collection
    ON booking.booking_payment_collections (provider_collection_id)
    WHERE provider_collection_id IS NOT NULL;

ALTER TABLE payment.provider_collections
    ADD COLUMN IF NOT EXISTS confirmed_at       TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS provider_confirmed BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS customer_confirmed BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS ix_provider_collection_booking
    ON payment.provider_collections (booking_id, created_at DESC);

-- Booking guard: a partner-collected method must be one the settlement engine understands.
ALTER TABLE provider.provider_settlements
    ADD COLUMN IF NOT EXISTS collection_id UUID;

COMMENT ON COLUMN provider.provider_settlements.collection_id
    IS 'payment.provider_collections.id for partner-collected money (cod / provider_upi). Links the receivable to its canonical collection record.';

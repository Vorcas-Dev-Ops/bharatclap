-- 051_cod_remit_reconcile_audit.sql
-- #14: COD cash-remittance reconciliation previously only flipped status to
-- 'verified' with no record of WHICH admin reconciled it (no audit trail) and no
-- notification to the provider who deposited the cash.
-- Add reconcile audit columns to payment.cash_remittances.

ALTER TABLE payment.cash_remittances
    ADD COLUMN IF NOT EXISTS reconciled_by   UUID,
    ADD COLUMN IF NOT EXISTS reconciled_at   TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS reconcile_notes TEXT;

CREATE INDEX IF NOT EXISTS idx_cash_remittances_reconciled_by
    ON payment.cash_remittances (reconciled_by)
    WHERE reconciled_by IS NOT NULL;

-- 047_cod_dispatch_enforcement.sql
-- BharatClap Migration — COD dues enforcement: timed suspension + payout netting
--
-- Purpose:
--   1. Track WHY and UNTIL when a provider is suspended for overdue/un-deposited COD dues
--      so the suspension can be auto-managed (warning -> suspend -> re-warn -> reinstate)
--      without clobbering admin-imposed blocks.
--   2. Record how much of a settlement's net payable was offset against outstanding COD dues
--      at payout time, so mixed COD + online providers have their COD liability netted off
--      automatically and the remainder paid out.

-- ── 1. Provider COD suspension bookkeeping ───────────────────────────────────
ALTER TABLE provider.providers
    ADD COLUMN IF NOT EXISTS cod_blocked_until  TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS cod_block_reason   VARCHAR(20);

COMMENT ON COLUMN provider.providers.cod_blocked_until IS 'When the current COD suspension becomes eligible for re-evaluation (re-warning cadence). Cleared on reinstatement.';
COMMENT ON COLUMN provider.providers.cod_block_reason  IS 'COD enforcement state marker: warning | cod_overdue (suspended by system) | NULL. Distinguishes system COD suspension from admin blocks.';

-- Only one active system COD-suspension expiry per provider is ever scanned by the cron.
CREATE INDEX IF NOT EXISTS ix_provider_cod_block_expiry
    ON provider.providers (cod_blocked_until)
    WHERE is_dispatch_blocked_by_cod = TRUE AND cod_blocked_until IS NOT NULL;

-- ── 2. Settlement COD offset tracking ────────────────────────────────────────
ALTER TABLE provider.provider_settlements
    ADD COLUMN IF NOT EXISTS cod_offset_amount NUMERIC(12,2) NOT NULL DEFAULT 0;

COMMENT ON COLUMN provider.provider_settlements.cod_offset_amount IS 'Portion of net_payable_amount netted against outstanding COD dues at payout. Effective transfer = net_payable_amount - cod_offset_amount. Persisted once for retry idempotency.';

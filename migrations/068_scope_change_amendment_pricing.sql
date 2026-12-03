-- 068_scope_change_amendment_pricing.sql
-- BharatClap PostgreSQL Migration — Gate 4A: scope-change repricing + configurable
-- amendment tax/commission snapshotting.
-- Owner: booking-service
--
-- Gate 4A builds the scope_change amendment ENGINE on top of the tables that
-- 060 (amendment state machine) and 065 (scope_change kind + refund table)
-- already created. It adds NOTHING that rewrites history:
--   * booking_amendments gains bookkeeping for repricing (quote_version for
--     re-approval invalidation, pricing_snapshot_version to point at the
--     immutable snapshot row the amendment produced, refund_idempotency_key so
--     a negative delta creates exactly one refund obligation).
--   * booking.booking_financial_snapshots gains the components the amended
--     quote must snapshot but had no column for (GST on commission, TDS, TCS)
--     plus the CONFIG VERSIONS and the raw calculation inputs (rounding
--     evidence). Every column is nullable with NO default, so the existing
--     version-1 "Initial booking snapshot" rows are byte-for-byte unchanged
--     and the 009 immutability trigger (UPDATE/DELETE forbidden) still holds.
--
-- Idempotency conventions (project standard): explicit BEGIN/COMMIT so this
-- file is applied WITHOUT psql -1; ADD COLUMN IF NOT EXISTS. No CHECK/FK is
-- tightened here (scope_change kind, the one-pending index and the refund
-- table were all created in 065).

BEGIN;

-- ── booking_amendments: repricing bookkeeping ────────────────────────────
-- quote_version bumps every time the provider re-quotes; approve must act on
-- the SAME quote_version the customer saw, else a later re-quote invalidates
-- a stale approval instead of silently applying a changed price.
ALTER TABLE booking.booking_amendments
    ADD COLUMN IF NOT EXISTS quote_version INT NOT NULL DEFAULT 1;

-- The booking_financial_snapshots.snapshot_version this amendment wrote when
-- it was applied (zero/negative delta) or will write on capture (positive
-- delta, finalised in Gate 4C). NULL until the money is actually booked.
ALTER TABLE booking.booking_amendments
    ADD COLUMN IF NOT EXISTS pricing_snapshot_version INT;

-- Idempotency key for the negative-delta refund obligation created in
-- booking_amendment_refunds (`<amendmentId>:SCOPE_REFUND`). Guarantees a
-- retried apply never queues a second refund for the same decrease.
ALTER TABLE booking.booking_amendments
    ADD COLUMN IF NOT EXISTS refund_idempotency_key TEXT;

-- ── booking_financial_snapshots: amended-breakdown components + versions ──
-- GST on the platform commission (statutory split the 043 snapshot lacked).
ALTER TABLE booking.booking_financial_snapshots
    ADD COLUMN IF NOT EXISTS commission_gst_amount NUMERIC(12,2);
-- Statutory TDS (194-O / IT Act) withheld on this snapshot's gross.
ALTER TABLE booking.booking_financial_snapshots
    ADD COLUMN IF NOT EXISTS tds_amount NUMERIC(12,2);
-- Statutory TCS (52 CGST) collected on this snapshot's gross.
ALTER TABLE booking.booking_financial_snapshots
    ADD COLUMN IF NOT EXISTS tcs_amount NUMERIC(12,2);

-- Configuration provenance: WHICH rule/version produced each rate. This is
-- what makes "configurable + versioned, never a hard-coded universal 18%"
-- auditable after the fact.
ALTER TABLE booking.booking_financial_snapshots
    ADD COLUMN IF NOT EXISTS commission_rule_version INT;
ALTER TABLE booking.booking_financial_snapshots
    ADD COLUMN IF NOT EXISTS commission_rule_source TEXT;      -- fee_rules | membership | manual
ALTER TABLE booking.booking_financial_snapshots
    ADD COLUMN IF NOT EXISTS platform_fee_source TEXT;         -- fee_rules | config_default
ALTER TABLE booking.booking_financial_snapshots
    ADD COLUMN IF NOT EXISTS tax_config_version TEXT;
ALTER TABLE booking.booking_financial_snapshots
    ADD COLUMN IF NOT EXISTS tax_config_source TEXT;           -- category_regime | env_override | default_regime

-- Full, lossless record of every input + rounding decision used to build the
-- snapshot, so the arithmetic can be re-derived exactly without re-running the
-- live resolver against (possibly changed) configuration.
ALTER TABLE booking.booking_financial_snapshots
    ADD COLUMN IF NOT EXISTS calc_inputs JSONB;

COMMENT ON COLUMN booking.booking_financial_snapshots.commission_gst_amount IS 'GST on the platform commission (statute/tax-regime driven, NOT a universal 18%)';
COMMENT ON COLUMN booking.booking_financial_snapshots.tax_config_version IS 'Versioned identifier of the tax-rate configuration applied to this snapshot';
COMMENT ON COLUMN booking.booking_financial_snapshots.calc_inputs IS 'Immutable record of resolver inputs + rounding for exact re-derivation';

COMMIT;

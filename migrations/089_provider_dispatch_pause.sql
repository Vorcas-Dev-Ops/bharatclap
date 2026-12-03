-- 089_provider_dispatch_pause.sql
-- BharatClap Migration — per-partner dispatch eligibility pause.
--
-- WHY THIS EXISTS
-- ---------------
-- The admin panel needs a per-partner switch that stops NEW dispatch for one
-- partner without touching anything else about that partner:
--
--   * The partner must stop receiving new offers in EVERY automatic dispatch
--     tier (nearby Tier 1 / Tier 2, the Tier 3 fallback, the batch dispatch
--     and the multi-schedule availability check).
--   * An offer that was already outstanding when the pause landed must not be
--     acceptable afterwards (a stale offer can never be accepted while paused).
--   * Existing bookings, the wallet, payouts, settlements and the partner's
--     app access must be COMPLETELY unaffected.
--
-- This is deliberately NOT the global subscription-eligibility switch that
-- migration 088 introduced. That switch lives in
-- provider.dispatch_settings -> 'subscriptionEligibilityEnforcement' and only
-- skips the wallet-balance-vs-lead-fee gate for EVERYONE at once. This
-- migration adds a per-partner flag that is checked independently: a partner
-- can be paused while the global switch is ACTIVE, and the global switch can
-- be PAUSED while this flag is FALSE.
--
-- INVARIANTS (enforced in code, recorded here so they are not undone):
--   * The flag is a DISPATCH flag only. It never changes provider.status,
--     access_status, kyc_status, onboarding_status, is_wallet_blocked or the
--     COD dispatch block, so no existing gate changes meaning.
--   * It never touches accounting tables, balances or transactions.
--   * It never cancels a booking. A booking that was accepted before the
--     pause stays accepted and keeps running to completion.
--   * Resume restores eligibility immediately — the candidate queries read the
--     column directly, there is no cache to expire.
--
-- AUDIT TRAIL
-- -----------
-- The change is recorded in provider.subscription_audit_logs, which is already
-- append-only (migration 009 installs a BEFORE UPDATE OR DELETE trigger on
-- it) and already scoped to one provider (provider_id NOT NULL). The row
-- carries the acting admin (performed_by), the timestamp (created_at) and the
-- reason (inside new_value). The flag write and the audit row are written in
-- ONE transaction, so a pause can never exist without its audit record.

BEGIN;

-- ── 1. The per-partner dispatch eligibility flag ────────────────────────────
ALTER TABLE provider.providers
    ADD COLUMN IF NOT EXISTS dispatch_paused        BOOLEAN   NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS dispatch_paused_at     TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS dispatch_paused_reason TEXT,
    ADD COLUMN IF NOT EXISTS dispatch_paused_by     UUID;

COMMENT ON COLUMN provider.providers.dispatch_paused IS
    'Per-partner dispatch eligibility flag. TRUE = the partner receives no new offers and cannot accept an outstanding offer. Affects dispatch only: bookings, wallet, payouts and app access are untouched.';
COMMENT ON COLUMN provider.providers.dispatch_paused_at IS
    'When the partner was last paused (NULL while active).';
COMMENT ON COLUMN provider.providers.dispatch_paused_reason IS
    'Reason recorded by the admin who last paused the partner.';
COMMENT ON COLUMN provider.providers.dispatch_paused_by IS
    'auth.users.id of the admin who last paused the partner.';

-- The paused set is expected to stay tiny, so a partial index on the paused
-- rows is enough to serve the admin "paused partners" filter without
-- indexing every active partner.
CREATE INDEX IF NOT EXISTS ix_providers_dispatch_paused
    ON provider.providers (created_at DESC)
    WHERE dispatch_paused;

-- The provider-service owns provider.* and writes these columns, so no
-- cross-schema grant is needed here.

COMMIT;

-- 088_dispatch_settings_audit_enforcement.sql
-- BharatClap Migration — Phase 1 of the dispatch enforcement work:
-- global subscription-eligibility enforcement switch + its audit trail.
--
-- WHY THIS EXISTS
-- ---------------
-- Feature 1 of the dispatch enhancement spec requires an admin-controlled
-- Pause / Resume switch for subscription eligibility:
--
--   * ACTIVE (default) — the normal behaviour. A provider whose wallet cannot
--     cover the lead fee is not offered jobs.
--   * PAUSED — the "insufficient wallet balance / lead-fee eligibility" gate is
--     skipped, so those providers are offered jobs again.
--
-- The switch must:
--   * persist in the database (no restart to apply)  -> stored in the existing
--     provider.dispatch_settings JSONB row, one key added here;
--   * be changeable only by authorized admins          -> enforced in the route
--     layer via the canonical providers:update permission cell;
--   * record who changed it, when, and the previous/new values
--                                                  -> provider.dispatch_settings_audit_logs.
--
-- INVARIANTS (enforced in code, recorded here so they are not undone):
--   * Pausing NEVER disables wallet accounting. The offer-time hold, the
--     accept-time deduction, the LEAD_FEE_RECOVERY outbox and the hold
--     release all keep running; a paused provider may go negative, which is
--     expected.
--   * Pausing NEVER lifts an account-level freeze. is_wallet_blocked (fraud /
--     COD suspension) and the negative-balance accept guard stay enforced.
--   * Pausing does NOT touch accounting tables, balances or transactions.
--
-- There is deliberately NO table for a counter and NO table for the setting
-- itself: the switch is one key in the JSONB row that already exists and
-- already has an admin CRUD surface. provider.subscription_audit_logs cannot be
-- reused because it requires provider_id NOT NULL and this is a global setting.

BEGIN;

-- ── 1. Audit trail for global dispatch settings ─────────────────────────────
-- One row per changed key. `old_value`/`new_value` are JSONB so a numeric
-- weight and a string state are both storable without a second table.
CREATE TABLE IF NOT EXISTS provider.dispatch_settings_audit_logs (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    setting_key        TEXT        NOT NULL,
    old_value          JSONB,
    new_value          JSONB,
    action             TEXT        NOT NULL,
    performed_by       UUID,
    performed_by_email TEXT,
    reason             TEXT,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE provider.dispatch_settings_audit_logs IS
    'Immutable audit trail for changes to global provider.dispatch_settings values.';
COMMENT ON COLUMN provider.dispatch_settings_audit_logs.action IS
    'SUBSCRIPTION_ENFORCEMENT_PAUSED | SUBSCRIPTION_ENFORCEMENT_RESUMED | DISPATCH_SETTINGS_UPDATED';

-- The admin panel reads "recent changes" newest-first.
CREATE INDEX IF NOT EXISTS ix_dispatch_settings_audit_created
    ON provider.dispatch_settings_audit_logs (created_at DESC);

-- Per-key history for a single setting.
CREATE INDEX IF NOT EXISTS ix_dispatch_settings_audit_key
    ON provider.dispatch_settings_audit_logs (setting_key, created_at DESC);

-- ── 2. Settings normalisation ───────────────────────────────────────────────
-- Add the enforcement key with its ACTIVE default. Every other key in the
-- stored JSONB is left untouched, and an existing explicit value is never
-- overwritten.
DO $$
DECLARE
    v_row_id   UUID;
    v_settings JSONB;
BEGIN
    SELECT id, settings INTO v_row_id, v_settings
      FROM provider.dispatch_settings
     ORDER BY created_at ASC
     LIMIT 1;

    IF v_row_id IS NULL THEN
        -- No row yet: create the single global row with the enforcement key.
        INSERT INTO provider.dispatch_settings (id, category_id, settings, created_at, updated_at)
        VALUES (gen_random_uuid(), NULL,
                jsonb_build_object('subscriptionEligibilityEnforcement', 'ACTIVE'),
                NOW(), NOW());
    ELSE
        UPDATE provider.dispatch_settings
           SET settings = COALESCE(settings, '{}'::jsonb)
                         || jsonb_build_object(
                              'subscriptionEligibilityEnforcement',
                              COALESCE(settings->>'subscriptionEligibilityEnforcement', 'ACTIVE')
                            ),
               updated_at = NOW()
         WHERE id = v_row_id;
    END IF;
END $$;

-- The provider-service owns provider.* and writes this row, so no cross-schema
-- grant is needed here. The audit table lives in the same schema.

COMMIT;

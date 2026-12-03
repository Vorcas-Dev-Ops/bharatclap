-- ─────────────────────────────────────────────────────────────────────────────
-- 091 · Subscription policy upsert + default policy catalogue
--
-- WHY
--   The admin screen "Provider Subscription Policies" reads one row per policy
--   tier and edits it in place ("Save Policy Changes"). The table shipped
--   empty and had no uniqueness constraint, so the old insert-only handler
--   appended a NEW row on every save — the screen kept growing and the saved
--   values never replaced the previous ones.
--
-- INVARIANTS
--   1. `provider.subscription_policies.tier` is unique: one row per tier.
--   2. Saving a policy updates that row; it never duplicates it.
--   3. The four tiers the screen renders always exist, seeded with the values
--      the platform actually enforces today (see the description fields):
--        · wallet_based → wallet required, ₹100 lead fee deducted (default
--          fallback of subscriptionCron when a plan expires)
--        · free_trial   → zero-fee trial window, default 30 days
--        · premium      → paid zero-fee access tier
--        · sponsored    → campaign / partner-manager zero-fee access tier
--      The grace period is the real 7-day soft landing used by the cron job.
--
-- AUDIT
--   No provider rows are touched; this only seeds configuration.
-- ─────────────────────────────────────────────────────────────────────────────

BEGIN;

-- 1. Collapse duplicate tiers, keeping the most recently created row.
DELETE FROM provider.subscription_policies a
USING provider.subscription_policies b
WHERE a.tier = b.tier
  AND (a.created_at, a.id) < (b.created_at, b.id);

-- 2. One row per tier => the admin screen can upsert instead of appending.
CREATE UNIQUE INDEX IF NOT EXISTS ux_subscription_policies_tier
  ON provider.subscription_policies (tier);

-- 3. Seed the default policy catalogue (idempotent).
INSERT INTO provider.subscription_policies (tier, rules, pricing)
VALUES
  (
    'wallet_based',
    '{
      "name": "Wallet-Based",
      "description": "Default model. The partner pays the standard lead fee from the wallet for every job they accept, so the wallet must stay above the minimum balance.",
      "requiresWallet": true,
      "deductsLeadFee": true,
      "durationDays": 30,
      "gracePeriodDays": 7,
      "isActive": true
    }'::jsonb,
    '{"model": "wallet_based", "currency": "INR", "leadFee": 100}'::jsonb
  ),
  (
    'free_trial',
    '{
      "name": "Free Trial",
      "description": "Zero-fee trial window for a new or returning partner. The wallet balance is not checked and no lead fee is deducted while the trial runs.",
      "requiresWallet": false,
      "deductsLeadFee": false,
      "durationDays": 30,
      "gracePeriodDays": 7,
      "isActive": true
    }'::jsonb,
    '{"model": "free_trial", "currency": "INR", "leadFee": 0}'::jsonb
  ),
  (
    'premium',
    '{
      "name": "Premium",
      "description": "Paid zero-fee access tier. The wallet balance is not checked and no lead fee is deducted while the subscription is active.",
      "requiresWallet": false,
      "deductsLeadFee": false,
      "durationDays": 365,
      "gracePeriodDays": 7,
      "isActive": true
    }'::jsonb,
    '{"model": "premium", "currency": "INR", "leadFee": 0}'::jsonb
  ),
  (
    'sponsored',
    '{
      "name": "Sponsored",
      "description": "Zero-fee access tier granted by a campaign or a partner manager. The wallet balance is not checked and no lead fee is deducted while the sponsorship runs.",
      "requiresWallet": false,
      "deductsLeadFee": false,
      "durationDays": 365,
      "gracePeriodDays": 7,
      "isActive": true
    }'::jsonb,
    '{"model": "sponsored", "currency": "INR", "leadFee": 0}'::jsonb
  )
ON CONFLICT (tier) DO NOTHING;

COMMENT ON TABLE provider.subscription_policies IS
  'Admin-managed subscription policy catalogue. One row per tier (unique). The UI contract (name, description, requiresWallet, deductsLeadFee, durationDays, gracePeriodDays, isActive) is stored in the rules jsonb bag.';

COMMIT;

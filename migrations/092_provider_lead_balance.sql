-- ─────────────────────────────────────────────────────────────────────────────
-- 092 · Provider lead-fee credit balance
--
-- WHY
--   The lead-credit ledger was ported from MongoDB to Postgres, but the
--   counter column never made it across: `LeadRepository.addLeadCredits` and
--   `LeadRepository.deductLeadCredits` both run
--
--       UPDATE provider.providers SET lead_balance = …
--
--   against a column that does not exist, so every write failed with
--   "column lead_balance does not exist". That broke
--
--     · the lead-package purchase verification (the credit grant rolled the
--       whole purchase back), and
--     · the admin "Manual Lead Adjustment" action on the Lead Package screen.
--
--   `provider.lead_transactions` and `provider.lead_package_credit_grants`
--   were migrated; only the balance column was missing.
--
-- MODEL
--   One lead credit waives ONE ₹100 lead fee (the platform's lead fee —
--   `leadService.getLeadBalance` converts wallet credit to leads at ₹100 and
--   `leadService.deductLeadOrWallet` charges exactly that fee).
--
--   · Credits are EARNED: bought with a lead package, or granted by an admin.
--   · Credits are SPENT: `deductLeadOrWallet` consumes one credit before it
--     falls back to charging the wallet.
--   · The wallet is still the fallback: a partner without credits pays the
--     ₹100 fee from the wallet exactly as before.
--
-- INVARIANTS
--   1. `lead_balance` is never negative (CHECK constraint + guarded updates).
--   2. The column starts at 0 for every existing partner, so no behaviour
--      changes for partners who have never bought a package.
--   3. Money is never created by this migration — it only adds a counter that
--      is written by the audited lead-credit paths.
--
-- AUDIT
--   No existing row is modified; the column is added with DEFAULT 0.
-- ─────────────────────────────────────────────────────────────────────────────

BEGIN;

ALTER TABLE provider.providers
    ADD COLUMN IF NOT EXISTS lead_balance INTEGER NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint
     WHERE conname = 'ck_providers_lead_balance'
       AND conrelid = 'provider.providers'::regclass
  ) THEN
    ALTER TABLE provider.providers
      ADD CONSTRAINT ck_providers_lead_balance CHECK (lead_balance >= 0);
  END IF;
END
$$;

COMMENT ON COLUMN provider.providers.lead_balance IS
  'Lead-fee credits owned by the partner. One credit waives one ₹100 lead fee. Earned through lead packages or an admin grant; spent before the wallet is charged.';

COMMIT;

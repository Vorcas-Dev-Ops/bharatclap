-- ── RazorpayX payout readiness: the identity that approves a payout ─────────
--
-- Audit finding (Phase 2, C6 - the wallet refund was unreachable)
-- -----------------------------------------------------------------------
-- provider.payouts.approved_by was created by migration 034 as
--
--     approved_by UUID REFERENCES auth.users(id)
--
-- and migration 035 moved every administrator OUT of auth.users into
-- auth.admins ("Deletes migrated admin rows from auth.users"). The approver of
-- a payout IS an administrator, so the foreign key has pointed at the wrong
-- table ever since 035.
--
-- Every administrator transition on a payout therefore failed with
--
--     ERROR: insert or update on table "payouts" violates foreign key
--            constraint "payouts_approved_by_fkey"
--
-- which the endpoint turned into a 500. That kills:
--
--   • the approval of a payout (pending -> approved): no payout can leave
--     'pending' at all
--   • the release of a payout (approved -> completed): the two-person rule
--     can never be exercised
--   • the rejection of a payout, and with it the wallet refund that audit
--     finding C6 requires - the partner's money stays debited with neither a
--     payout nor a credit
--
-- The fix re-points the foreign key at the table the administrators live in.
-- A payout that was approved before the cutover keeps its approver: the uuid
-- did not change, only the table it lives in, so those rows become valid again
-- instead of being rewritten.
--
-- The two-person rule itself is untouched:
--   chk_payout_approval_needs_requester still requires a requester and an
--   approver who is not the requester for every status past 'pending'.
--
-- Forward-only: historical migrations are never edited (migrations/runner.ts
-- hard-stops on a checksum mismatch).

BEGIN;

-- 1. The stale foreign key goes away.
ALTER TABLE provider.payouts
    DROP CONSTRAINT IF EXISTS payouts_approved_by_fkey;

-- 2. The approver of a payout is an administrator.
--
-- NOT VALID on purpose: a payout whose recorded approver is neither an
-- administrator nor a user can never satisfy the constraint. Those rows are
-- reported below instead of being rewritten, because rewriting them would mean
-- inventing an approver. Every new or updated row is still checked.
ALTER TABLE provider.payouts
    ADD CONSTRAINT payouts_approved_by_fkey
    FOREIGN KEY (approved_by) REFERENCES auth.admins(id) NOT VALID;

COMMENT ON COLUMN provider.payouts.approved_by IS
    'The administrator that approved the payout. Administrators live in auth.admins - migration 035 moved them out of auth.users, which is what this foreign key used to point at.';

-- 3. Report the rows that no administrator can satisfy.
--
-- A payout whose status does not need an approver loses the dangling value.
-- A payout that does need one keeps it: a migration must not change the
-- financial state of a payout, so it is left for an operator to resolve.
DO $$
DECLARE
    cleared_count INTEGER;
    kept_count    INTEGER;
BEGIN
    SELECT count(*) INTO cleared_count
    FROM provider.payouts py
    WHERE py.approved_by IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM auth.admins a WHERE a.id = py.approved_by)
      AND py.status NOT IN ('approved', 'processing', 'completed', 'paid');

    UPDATE provider.payouts py
    SET approved_by = NULL
    WHERE py.approved_by IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM auth.admins a WHERE a.id = py.approved_by)
      AND py.status NOT IN ('approved', 'processing', 'completed', 'paid');

    SELECT count(*) INTO kept_count
    FROM provider.payouts py
    WHERE py.approved_by IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM auth.admins a WHERE a.id = py.approved_by)
      AND py.status IN ('approved', 'processing', 'completed', 'paid');

    IF cleared_count > 0 THEN
        RAISE NOTICE 'provider.payouts: cleared the dangling approver of % payout(s).', cleared_count;
    END IF;

    IF kept_count > 0 THEN
        RAISE NOTICE 'provider.payouts: % payout(s) still carry an approver that is not an administrator and need an operator to resolve them.', kept_count;
    END IF;
END $$;

-- 4. Validate the constraint when every row can satisfy it.
--
-- A payout that was approved before the cutover keeps its approver: the uuid
-- did not change, only the table it lives in, so those rows are valid again.
-- Only a payout whose approver was never an administrator blocks the
-- validation, and for that case the constraint stays NOT VALID - it is still
-- enforced on every write.
DO $$
DECLARE
    broken_count INTEGER;
BEGIN
    SELECT count(*) INTO broken_count
    FROM provider.payouts py
    WHERE py.approved_by IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM auth.admins a WHERE a.id = py.approved_by);

    IF broken_count = 0 THEN
        ALTER TABLE provider.payouts VALIDATE CONSTRAINT payouts_approved_by_fkey;
    ELSE
        RAISE NOTICE 'provider.payouts: the approver constraint stays NOT VALID - % row(s) still carry an approver that is not an administrator.', broken_count;
    END IF;
END $$;

COMMIT;
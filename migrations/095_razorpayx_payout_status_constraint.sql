-- ── RazorpayX payout readiness: settlement status constraint + UTR hygiene ──
--
-- Audit finding C1 (Phase 1)
-- --------------------------
-- provider.provider_settlements_status_check lost two status values that the
-- application still writes:
--
--   • migration 027 added 'refund_pending' and 'refunded'
--   • migration 039 DROPPED and re-ADDED the constraint without them
--
-- provider-service/src/routes/payoutRoutes.ts writes 'refund_pending' (case 1
-- and case 2) and 'refunded' (case 3); provider-service/src/services/
-- batchSettlementProcessor.ts writes 'refund_pending'. Every one of those
-- writes now fails with a CHECK violation (SQLSTATE 23514), so:
--
--   • a refund never blocks the payout of the refunded booking
--   • the case-3 wallet clawback never runs, so the partner keeps the money
--     for a booking the platform already refunded
--
-- This is a forward-only corrective migration. Historical migrations are never
-- edited: migrations/runner.ts hard-stops on a checksum mismatch.
--
-- Audit finding: 'disputed' naming
-- -------------------------------
-- 027 introduced 'disputed'; 039 replaced it with 'disputed_on_hold'. No
-- backend code writes either value against provider.provider_settlements
-- (grep across provider-service, payment-service and booking-service finds no
-- `SET status = 'disputed*'` on this table), so the rename cost no data.
-- The admin frontend's settlement status union
-- (frontend/components/admin/starter-kit/tabs/SettlementsManagerTab.tsx) still
-- declares 'disputed', so both spellings are accepted here and the vocabulary
-- stays valid on both sides of the wire.
--
-- The status list is only ever widened: every value the previous constraint
-- allowed stays allowed, so no existing row can become invalid.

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
        'disputed',
        'disputed_on_hold',
        'held_by_admin',
        'cod_pending',
        'cod_settled',
        'cancelled',
        'refund_pending',
        'refunded'
    ));

-- provider.ix_settlement_refund was created by 027 against 'refund_pending' and
-- 'refunded'. Those values were forbidden by the constraint, so the index could
-- never match a row and every refund sweep silently scanned nothing. It needs
-- no change: with the constraint restored it becomes live again.

-- ── UTR hygiene ────────────────────────────────────────────────────────────
--
-- Before this fix the payout paths wrote a fabricated `UTR_<timestamp>` /
-- `UTR_REC_<timestamp>` into payout_utr whenever the gateway did not send a
-- UTR. A timestamp is not a bank reference, and because every writer keeps the
-- first value it sees, a real UTR could never replace it - statement
-- reconciliation against the bank could never match. Clear the fabricated
-- values so the gateway's real UTR can be stored when it arrives.
--
-- A genuine NEFT/RTGS/IMPS UTR is numeric (or an RTGS-style alphanumeric
-- reference) and never looks like `UTR_<digits>`, so this cannot touch a real
-- bank reference.

UPDATE provider.provider_settlements
SET payout_utr = NULL
WHERE payout_utr ~ '^UTR(_REC)?_[0-9]+$';

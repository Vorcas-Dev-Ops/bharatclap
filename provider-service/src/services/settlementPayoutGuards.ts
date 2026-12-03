/**
 * Shared vocabulary for the RazorpayX settlement payout state machine.
 *
 * Two writers move `provider.provider_settlements.status`:
 *
 *   • the batch processor, right after the RazorpayX gateway call returns
 *   • the RazorpayX payout webhook, whenever the gateway feels like it
 *
 * They race. The gateway can answer `processing` while `payout.processed` is
 * already on the wire, so the processor's UPDATE and the webhook's UPDATE can
 * land in either order against the same row. Both writers therefore have to
 * agree on which statuses are final, and the lists live here so a single edit
 * changes both sides.
 */

/**
 * Statuses the payout can never leave again. A settlement in one of these is
 * never re-paid, and a late gateway event must not push it back into the
 * payout queue or into a failure state.
 */
export const SETTLEMENT_PAYOUT_FINAL_STATUSES: readonly string[] = [
  'reversed',
  'cancelled',
  'refunded',
];

/**
 * Statuses that mean the money already moved (or was deliberately not moved).
 *
 * The processor must never overwrite one of these with its own weaker answer:
 * when the webhook has already recorded `paid` together with the real UTR, a
 * late `processing` answer from the gateway call must not undo it.
 */
export const SETTLEMENT_PAYOUT_SETTLED_STATUSES: readonly string[] = [
  'paid',
  ...SETTLEMENT_PAYOUT_FINAL_STATUSES,
];

/**
 * Statuses that must not be overwritten by a gateway event that only reports
 * progress (`payout.initiated`, `payout.queued`, `payout.pending`,
 * `payout.rejected`, `payout.failed`).
 *
 * `paid` is in the list because the money already moved, and the final
 * statuses are in it because the payout can never leave them.
 */
export const SETTLEMENT_PAYOUT_UNSETTLED_STATUSES: readonly string[] = [
  'paid',
  ...SETTLEMENT_PAYOUT_FINAL_STATUSES,
];

/** True when the settlement has reached a status that must not be downgraded. */
export const isSettlementPayoutFinal = (status: string | null | undefined): boolean =>
  SETTLEMENT_PAYOUT_FINAL_STATUSES.includes(String(status || ''));

/** True when the settlement's money has already moved. */
export const isSettlementPayoutSettled = (status: string | null | undefined): boolean =>
  SETTLEMENT_PAYOUT_SETTLED_STATUSES.includes(String(status || ''));

/**
 * SQL fragment for a guarded status write.
 *
 * `CASE WHEN status::text = ANY($n::text[]) THEN status ELSE $m END` keeps the
 * stored status when it is already settled and writes the new one otherwise.
 * Postgres evaluates the CASE against the row as it is locked for the update,
 * so the guard holds without an optimistic-concurrency retry loop.
 *
 * The status list is bound as a parameter, never interpolated, so the single
 * source of truth for the vocabulary is the array above.
 */
export const SETTLEMENT_STATUS_GUARD_SQL = 'CASE WHEN status::text = ANY($2::text[]) THEN status ELSE $3 END';

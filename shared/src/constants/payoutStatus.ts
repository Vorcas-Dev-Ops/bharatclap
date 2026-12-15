/**
 * The payout and provider-settlement status vocabularies.
 *
 * Both are CHECK constrained by the schema — `provider.payouts.status`
 * (migrations/034) and `provider.provider_settlements.status`
 * (migrations/095) — so the lists here are the application-side mirror of a
 * contract the database already enforces. A status that is not in the list
 * can never be written.
 */
export const PAYOUT_STATUSES = [
  'pending', 'processing', 'approved', 'completed', 'paid', 'failed', 'reversed', 'rejected',
] as const;
export type PayoutStatus = (typeof PAYOUT_STATUSES)[number];

export const PROVIDER_SETTLEMENT_STATUSES = [
  'pending_hold', 'ready_for_payout', 'processing',
  'paid', 'failed', 'reversed',
  'disputed', 'disputed_on_hold', 'held_by_admin',
  'cod_pending', 'cod_settled', 'cancelled',
  'refund_pending', 'refunded',
] as const;
export type ProviderSettlementStatus = (typeof PROVIDER_SETTLEMENT_STATUSES)[number];

/**
 * Statuses from which a payout will never reach the partner's bank.
 *
 * Every transition INTO one of these must give the request-time wallet debit
 * back.
 */
export const PAYOUT_TERMINAL_FAILURE_STATUSES = ['failed', 'rejected', 'reversed'] as const;

/** The payouts that have not reached the bank yet. */
export const PAYOUT_IN_FLIGHT_STATUSES = ['pending', 'approved', 'processing'] as const;

/** The payouts that reached the bank. */
export const PAYOUT_SETTLED_STATUSES = ['completed', 'paid'] as const;

/** The payouts for which the database requires a recorded approver. */
export const PAYOUT_STATUSES_REQUIRING_APPROVER = ['approved', 'processing', 'completed', 'paid'] as const;

/** The provider settlements that are still waiting to be paid out. */
export const SETTLEMENT_PENDING_STATUSES = ['pending_hold', 'ready_for_payout', 'processing'] as const;

/**
 * The payout status machine. A transition that is not listed here is rejected
 * with a 400, so this table is the single authority on what may follow what.
 */
export const PAYOUT_VALID_TRANSITIONS: Record<string, string[]> = {
  pending: ['approved', 'rejected'],
  approved: ['processing', 'completed', 'rejected'],
  processing: ['completed', 'failed', 'reversed'],
  failed: ['processing', 'rejected'],
  completed: ['reversed'],
  reversed: [],
  rejected: [],
};

export const isPayoutTerminalFailure = (status: unknown): boolean =>
  typeof status === 'string' && (PAYOUT_TERMINAL_FAILURE_STATUSES as readonly string[]).includes(status);

export const isPayoutInFlight = (status: unknown): boolean =>
  typeof status === 'string' && (PAYOUT_IN_FLIGHT_STATUSES as readonly string[]).includes(status);

export const isPayoutSettled = (status: unknown): boolean =>
  typeof status === 'string' && (PAYOUT_SETTLED_STATUSES as readonly string[]).includes(status);

export const isPendingProviderSettlement = (status: unknown): boolean =>
  typeof status === 'string' && (SETTLEMENT_PENDING_STATUSES as readonly string[]).includes(status);
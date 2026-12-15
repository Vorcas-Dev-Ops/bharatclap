/**
 * Canonical payment-collection status vocabulary.
 *
 * A collection is confirmed once the cash was confirmed by one side or
 * confirmed by both. From that point it can never move again: a repeat
 * confirmation must be a no-op, not a transition backwards.
 */

/** The statuses a collection can never leave. */
export const CONFIRMED_COLLECTION_STATUSES = [
  'CASH_CONFIRMED',
  'CONFIRMED_BY_BOTH',
  'VERIFIED',
] as const;

/**
 * True when the status is one of the confirmed ones.
 *
 * The comparison is exact, so a caller that wants case-insensitive matching
 * normalises the value itself — exactly as it did before.
 */
export const isConfirmedCollectionStatus = (status?: string | null): boolean =>
  !!status && (CONFIRMED_COLLECTION_STATUSES as readonly string[]).includes(status);
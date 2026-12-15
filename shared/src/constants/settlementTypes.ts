/**
 * Canonical settlement vocabulary.
 *
 * A booking's money is either held by the platform ('online') or collected by
 * the partner ('cod' / 'provider_upi'). Guessing wrong pays a partner for money
 * the platform never received, so the type list, the accepted spellings and
 * the resolution rules live in exactly one place and every service reads them
 * from here instead of re-typing its own switch.
 *
 * The three services that used to carry a private copy each disagreed about
 * the unknown case: one threw, one returned null and one accepted an extra
 * spelling. The resolver below makes the *rules* shared while leaving each
 * caller free to keep its own error message.
 */

/** Every settlement type the platform knows. */
export const SETTLEMENT_TYPES = ['online', 'cod', 'provider_upi'] as const;

export type SettlementType = (typeof SETTLEMENT_TYPES)[number];

/**
 * Inbound spellings that resolve to each settlement type.
 *
 * Bare 'upi' is deliberately absent: that is the platform's own collection,
 * not the partner's.
 */
export const SETTLEMENT_TYPE_ALIASES: Readonly<Record<SettlementType, readonly string[]>> = {
  online: ['online', 'prepaid'],
  cod: ['cod', 'cash'],
  provider_upi: ['provider_upi'],
};

/** The provider settlement API additionally accepts the hyphenated spelling. */
export const HYPHENATED_PROVIDER_UPI = 'provider-upi';

/**
 * Methods that are already settled the moment the partner accepts the job, so
 * the "skip online authorization" branch applies.
 */
export const OFFLINE_SETTLED_PAYMENT_METHODS = ['cod', 'cash', 'provider_upi'] as const;

export interface SettlementResolutionOptions {
  /** Accept 'provider-upi' in addition to 'provider_upi'. */
  allowHyphenatedProviderUpi?: boolean;
}

/** Trimmed, lower-cased form of an inbound payment method. */
export const normalizeSettlementValue = (value: unknown): string =>
  String(value ?? '').trim().toLowerCase();

/**
 * Resolve an inbound payment method to a settlement type.
 *
 * Returns null for anything unrecognised: the caller decides what an unknown
 * value means (reject it, or skip the record) rather than defaulting to
 * 'online', which would pay a partner for money the platform never took.
 */
export const resolveSettlementType = (
  value: unknown,
  options: SettlementResolutionOptions = {},
): SettlementType | null => {
  const raw = normalizeSettlementValue(value);
  if (!raw) return null;
  if (raw === HYPHENATED_PROVIDER_UPI && options.allowHyphenatedProviderUpi) {
    return 'provider_upi';
  }
  for (const type of SETTLEMENT_TYPES) {
    if ((SETTLEMENT_TYPE_ALIASES[type] as readonly string[]).includes(raw)) return type;
  }
  return null;
};

/** True when the partner, not the platform, holds the customer's money. */
export const isPartnerCollected = (type: SettlementType): boolean => type !== 'online';

/** Settlement starts as a payout hold (platform holds funds) or a receivable. */
export const settlementStatusFor = (type: SettlementType): 'pending_hold' | 'cod_pending' =>
  type === 'online' ? 'pending_hold' : 'cod_pending';

/**
 * True for the cash-settled payment methods.
 *
 * Lower-cases but does NOT trim, so it matches how booking rows are stored and
 * how the lifecycle and slot-hold paths have always read them.
 */
export const isOfflineSettledMethod = (value: unknown): boolean =>
  (OFFLINE_SETTLED_PAYMENT_METHODS as readonly string[]).includes(
    String(value || '').toLowerCase()
  );
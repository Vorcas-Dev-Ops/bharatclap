/**
 * Settlement payment-type resolution.
 *
 * Both the settlement creator and the booking-side outbox poller used to
 * collapse anything that was not 'cod' into 'online'. For money the partner
 * collected (cash or their own UPI), that means the platform would create a
 * payout for money it never received. Every path now goes through this module
 * and an unknown value is a hard error.
 */
export type SettlementType = 'online' | 'cod' | 'provider_upi';

export const SETTLEMENT_TYPES: readonly SettlementType[] = ['online', 'cod', 'provider_upi'];

/** True when the partner, not the platform, holds the customer's money. */
export const isPartnerCollected = (type: SettlementType): boolean => type !== 'online';

/**
 * Normalise an inbound payment method into a settlement type.
 * Throws on anything unrecognised — callers must map it to a 4xx, never a default.
 */
export const resolveSettlementType = (value: unknown): SettlementType => {
  const raw = String(value ?? '')
    .trim()
    .toLowerCase();

  switch (raw) {
    case 'online':
    case 'prepaid':
      return 'online';
    case 'cod':
    case 'cash':
      return 'cod';
    // 'upi' alone is NOT provider_upi: that is the platform's own UPI collection.
    case 'provider_upi':
    case 'provider-upi':
      return 'provider_upi';
    default:
      throw new Error(`UNSUPPORTED_PAYMENT_TYPE: '${raw}'`);
  }
};

/** Settlement starts as a payout hold (platform holds funds) or a receivable. */
export const settlementStatusFor = (type: SettlementType): 'pending_hold' | 'cod_pending' =>
  type === 'online' ? 'pending_hold' : 'cod_pending';

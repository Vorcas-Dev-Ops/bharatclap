/**
 * Settlement payment-type resolution.
 *
 * Both the settlement creator and the booking-side outbox poller used to
 * collapse anything that was not 'cod' into 'online'. For money the partner
 * collected (cash or their own UPI), that means the platform would create a
 * payout for money it never received. Every path now goes through this module
 * and an unknown value is a hard error.
 *
 * The vocabulary itself lives in @bharatclap/shared, so booking-service and
 * provider-service cannot drift apart. Only the POLICY differs here: an
 * unknown value is a hard error, and the hyphenated 'provider-upi' spelling
 * is accepted.
 */
import {
  SETTLEMENT_TYPES,
  isPartnerCollected,
  resolveSettlementType as resolveSettlementTypeOrNull,
  settlementStatusFor,
  type SettlementType,
} from '@bharatclap/shared';

export { SETTLEMENT_TYPES, isPartnerCollected, settlementStatusFor };
export type { SettlementType };

/**
 * Normalise an inbound payment method into a settlement type.
 * Throws on anything unrecognised — callers must map it to a 4xx, never a default.
 */
export const resolveSettlementType = (value: unknown): SettlementType => {
  const raw = String(value ?? '')
    .trim()
    .toLowerCase();

  // 'upi' alone is NOT provider_upi: that is the platform's own UPI collection.
  const resolved = resolveSettlementTypeOrNull(value, { allowHyphenatedProviderUpi: true });
  if (!resolved) {
    throw new Error(`UNSUPPORTED_PAYMENT_TYPE: '${raw}'`);
  }
  return resolved;
};

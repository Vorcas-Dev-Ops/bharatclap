/**
 * amendmentPricingResolver.ts — Gate 4A effective-scope repricing math.
 *
 * Pure, decimal and side-effect free. It takes an already-resolved rate set
 * (see amendmentPricingConfig.ts) and produces the FULL separated breakdown the
 * snapshot must carry, by delegating the statutory arithmetic to the shared
 * calculateSettlement engine (the same canonical Money/decimal path the live
 * settlement uses — so there is exactly ONE definition of these numbers in the
 * codebase and this gate does not fork it).
 *
 * The eight components required by the brief:
 *   1 serviceTaxableValue  2 serviceGst  3 platformFee (customer, incl GST)
 *   4 platformFeeGst       5 commission  6 gstOnCommission
 *   7 providerNet          8 customerFinalPayable
 * ...plus TDS/TCS and the config provenance, all carried into the snapshot.
 *
 * Nothing here knows about HTTP, the DB, or the live quote HMAC path.
 */
import {
  calculateSettlement,
  Money,
  type ProviderTaxProfile,
  type SettlementType,
  type TaxRegime,
} from '@bharatclap/shared';
import type { ResolvedRateConfig } from './amendmentPricingConfig';

export type AmendmentPaymentType = SettlementType;

export interface AmendmentBreakdown {
  currency: 'INR';
  paymentType: AmendmentPaymentType;
  serviceTaxableValue: number;   // 1 gross service value
  serviceGstRatePct: number;
  serviceGst: number;            // 2
  platformFee: number;           // 3 GST-inclusive customer platform fee
  platformFeeBase: number;
  platformFeeGst: number;        // 4
  commissionPct: number;
  commission: number;            // 5
  gstOnCommission: number;       // 6
  tdsAmount: number;
  tcsAmount: number;
  providerNet: number;           // 7 net payable to provider
  customerFinalPayable: number;  // 8 total the customer pays
  codDueAmount: number;
  config: ResolvedRateConfig['config'] & {
    taxRegime: TaxRegime;
    serviceGstRatePct: number;
    gstRateOnCommissionPct: number;
    commissionPct: number;
  };
  inputs: {
    grossServiceValue: number;
    platformFeeInclusive: number;
    rounding: 'ROUND_HALF_UP@2dp';
    decimalSource: 'shared/Money (decimal.js)';
  };
}

/**
 * Compute the full amended breakdown for one effective scope. All money flows
 * through Money/decimal inside calculateSettlement; we only read the results.
 */
export function computeAmendmentBreakdown(params: {
  grossServiceValue: number | string;
  rates: ResolvedRateConfig;
  provider: ProviderTaxProfile;
  paymentType: AmendmentPaymentType;
}): AmendmentBreakdown {
  const gross = Money.from(params.grossServiceValue as any);
  const result = calculateSettlement({
    grossAmount: gross.toNumber(),
    commissionPercentage: params.rates.commissionPct,
    paymentType: params.paymentType,
    taxRegime: params.rates.taxRegime,
    provider: params.provider,
    platformFeeInclusive: params.rates.platformFeeInclusive,
    serviceGstRatePct: params.rates.serviceGstRatePct,
    gstRateOnCommission: params.rates.gstRateOnCommissionPct,
    statutoryRates: params.rates.statutoryRates,
  });

  return {
    currency: 'INR',
    paymentType: params.paymentType,
    serviceTaxableValue: result.grossAmount,
    serviceGstRatePct: params.rates.serviceGstRatePct,
    serviceGst: result.serviceGstAmount,
    platformFee: result.platformFeeInclusive,
    platformFeeBase: result.platformFeeBase,
    platformFeeGst: result.platformFeeGst,
    commissionPct: params.rates.commissionPct,
    commission: result.commissionAmount,
    gstOnCommission: result.gstOnCommission,
    tdsAmount: result.tdsAmount,
    tcsAmount: result.tcsAmount,
    providerNet: result.providerNet,
    customerFinalPayable: result.customerTotalAmount,
    codDueAmount: result.codDueAmount,
    config: {
      ...params.rates.config,
      taxRegime: params.rates.taxRegime,
      serviceGstRatePct: params.rates.serviceGstRatePct,
      gstRateOnCommissionPct: params.rates.gstRateOnCommissionPct,
      commissionPct: params.rates.commissionPct,
    },
    inputs: {
      grossServiceValue: gross.toNumber(),
      platformFeeInclusive: params.rates.platformFeeInclusive,
      rounding: 'ROUND_HALF_UP@2dp',
      decimalSource: 'shared/Money (decimal.js)',
    },
  };
}

export interface RepricingDelta {
  /** proposed − current customer payable (2dp). >0 collect, <0 refund, 0 none. */
  customerPayableDelta: number;
  /** proposed − current provider net (2dp). Informational for the earnings view. */
  providerNetDelta: number;
  direction: 'increase' | 'decrease' | 'zero';
}

/** Canonical decimal delta between the current and the amended payable. */
export function computeRepricingDelta(params: {
  currentCustomerPayable: number | string;
  proposedCustomerPayable: number | string;
  currentProviderNet: number | string;
  proposedProviderNet: number | string;
}): RepricingDelta {
  const payable = Money.from(params.proposedCustomerPayable as any)
    .sub(Money.from(params.currentCustomerPayable as any))
    .round();
  const net = Money.from(params.proposedProviderNet as any)
    .sub(Money.from(params.currentProviderNet as any))
    .round();
  const direction: RepricingDelta['direction'] =
    payable.isPositive() ? 'increase' : payable.isNegative() ? 'decrease' : 'zero';
  return {
    customerPayableDelta: payable.toNumber(),
    providerNetDelta: net.toNumber(),
    direction,
  };
}

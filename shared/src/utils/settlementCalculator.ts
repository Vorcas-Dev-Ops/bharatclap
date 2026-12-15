// ponytail: Authoritative Settlement & Tax Calculation Engine (Statutory Compliance 2026)
import { Money } from './money';
import type { SettlementType } from '../constants/settlementTypes';

export type TaxRegime = 'SECTION_9_5_ECO' | 'PROVIDER_SUPPLY' | 'STANDARD_TCS' | 'EXEMPT';

export interface ProviderTaxProfile {
  isPanVerified: boolean;
  isGstRegistered: boolean;
  panNumber?: string;
  annualGrossSalesFy?: number; // Running total in INR for Section 194-O exemption threshold
}

export interface StatutoryRateConfig {
  tdsStandardRatePct?: number;   // 0.1% default under Section 194-O (effective Oct 2024 / Act 2025)
  tdsNoPanRatePct?: number;      // 5.0% default without PAN
  tdsIndividualThreshold?: number; // ₹5,00,000 individual seller annual threshold
  tcsRatePct?: number;           // 0.5% default under Section 52 (effective July 2024)
}

export interface GigWelfareLevyRule {
  state: string;                 // e.g., 'KA'
  ratePct: number;              // e.g., 1.0%
  capAmountPerPayout?: number;  // e.g., ₹1.50 cap for professional activity providers
}

export interface SettlementInput {
  grossAmount: number;             // Service amount (svc)
  commissionPercentage: number;    // e.g., 15%
  paymentType: SettlementType;
  taxRegime: TaxRegime;
  provider: ProviderTaxProfile;
  platformFeeInclusive?: number;   // GST-inclusive platform fee (default ₹49)
  serviceGstRatePct?: number;      // 5% default for SECTION_9_5_ECO, 0 for others unless CA configured
  gstRateOnCommission?: number;    // 18% default for PROVIDER_SUPPLY, 0% for SECTION_9_5_ECO
  statutoryRates?: StatutoryRateConfig;
  gigWelfareRule?: GigWelfareLevyRule;
}

export interface SettlementCalculationResult {
  grossAmount: number;             // Base service amount (svc)
  serviceGstAmount: number;        // Service GST (e.g. ₹50 under Sec 9(5) ECO)
  platformFeeInclusive: number;    // Platform fee incl GST (e.g. ₹49)
  platformFeeBase: number;         // Platform fee base (e.g. ₹41.53)
  platformFeeGst: number;          // Platform fee 18% GST (e.g. ₹7.47)
  commissionAmount: number;        // Platform commercial commission (e.g. ₹150)
  gstOnCommission: number;         // GST on commission (e.g. ₹0 in 9(5), ₹27 in PROVIDER_SUPPLY)
  tdsAmount: number;               // Statutory TDS (e.g. ₹1)
  tcsAmount: number;               // Statutory TCS (e.g. ₹0)
  providerNet: number;             // Provider net entitlement (e.g. ₹849)
  customerTotalAmount: number;     // Total customer payable (svc + svc_gst + fee_incl = ₹1,099)
  netPayableToProvider: number;    // Disbursed to provider for online jobs (₹849)
  codDueAmount: number;            // Amount owed to platform for COD jobs (₹250)
  providerRetainedCod: number;     // Cash kept by provider on COD jobs (₹849)
  platformGigLevy: {
    state: string;
    amount: number;
    isPlatformExpense: true;       // NEVER deducted from provider payout
  } | null;
  explainability: {
    taxRegime: TaxRegime;
    tdsRatePct: number;
    tcsRatePct: number;
    isPanMissing: boolean;
    isTdsExemptThreshold: boolean;
    note: string;
  };
}

export function calculateSettlement(input: SettlementInput): SettlementCalculationResult {
  const gross = Money.from(input.grossAmount);
  const commPct = Number(input.commissionPercentage || 0);

  // 1. Platform Fee (GST-inclusive with fixed 18% GST): fee_base = round(fee_incl / 1.18, 2)
  const feeIncl = Money.from(input.platformFeeInclusive ?? 49);
  const feeBase = feeIncl.div(1.18).round();
  const feeGst = feeIncl.sub(feeBase).round();

  // 2. Service GST: 5% for SECTION_9_5_ECO, 0% for others unless CA configured
  const isEco95 = input.taxRegime === 'SECTION_9_5_ECO';
  const defaultSvcGstPct = isEco95 ? 5.0 : 0.0;
  const svcGstPct = input.serviceGstRatePct ?? defaultSvcGstPct;
  const serviceGst = Money.percentage(gross, svcGstPct).round();

  // 3. Commercial Commission
  const commission = Money.percentage(gross, commPct).round();

  // 4. GST on Commission: 18% for PROVIDER_SUPPLY / STANDARD_TCS, 0% for SECTION_9_5_ECO as per statutory spec
  let commGstPct = 0;
  if (input.taxRegime === 'PROVIDER_SUPPLY' || input.taxRegime === 'STANDARD_TCS') {
    commGstPct = input.gstRateOnCommission ?? 18.0;
  } else if (input.gstRateOnCommission !== undefined) {
    commGstPct = input.gstRateOnCommission;
  }
  const gstOnCommission = Money.percentage(commission, commGstPct).round();

  // 5. Statutory TDS (Section 194-O / Section 393(1) IT Act 2025)
  // Standard: 0.1%. Without PAN: 5.0%.
  const tdsStandardRate = input.statutoryRates?.tdsStandardRatePct ?? 0.1;
  const tdsNoPanRate = input.statutoryRates?.tdsNoPanRatePct ?? 5.0;
  const tdsThreshold = input.statutoryRates?.tdsIndividualThreshold ?? 500000;

  const isPanMissing = !input.provider.isPanVerified;
  let isTdsExemptThreshold = false;
  let effectiveTdsRatePct = isPanMissing ? tdsNoPanRate : tdsStandardRate;

  // Check individual threshold if annual gross sales provided and PAN verified
  if (!isPanMissing && input.provider.annualGrossSalesFy !== undefined) {
    if (input.provider.annualGrossSalesFy + input.grossAmount <= tdsThreshold) {
      isTdsExemptThreshold = true;
      effectiveTdsRatePct = 0;
    }
  }

  // TDS is deducted on gross booking value
  const tds = isTdsExemptThreshold ? Money.zero() : Money.percentage(gross, effectiveTdsRatePct).round();

  // 6. Statutory GST TCS (Section 52 CGST Act)
  // In Section 9(5) ECO services, TCS does NOT apply (0%).
  // TCS (0.5%) applies only if provider is GST registered and service is outside Section 9(5).
  let effectiveTcsRatePct = 0;
  if ((input.taxRegime === 'PROVIDER_SUPPLY' || input.taxRegime === 'STANDARD_TCS') && input.provider.isGstRegistered) {
    effectiveTcsRatePct = input.statutoryRates?.tcsRatePct ?? 0.5;
  }
  const tcs = Money.percentage(gross, effectiveTcsRatePct).round();

  // 7. Provider Net Entitlement: svc - commission - comm_gst - tds - tcs
  let providerNet = gross.sub(commission).sub(gstOnCommission).sub(tds).sub(tcs).round();
  if (providerNet.isNegative()) providerNet = Money.zero();

  // 8. Total Customer Payable: svc + svc_gst + fee_incl
  const customerTotal = gross.add(serviceGst).add(feeIncl).round();

  // 9. Payment Settlement Modes (Online vs COD)
  let netPayable = Money.zero();
  let codDue = Money.zero();
  let providerRetainedCod = 0;

  if (input.paymentType === 'online') {
    // Online: Platform holds funds, disburses providerNet
    netPayable = providerNet;
    codDue = Money.zero();
    providerRetainedCod = 0;
  } else {
    // COD: Provider collected full cash in hand (customerTotal = svc + svc_gst + fee_incl).
    // Platform due = provider_cash - provider_net
    // = commission + comm_gst + tds + tcs + svc_gst + fee_incl
    const providerCash = customerTotal;
    codDue = providerCash.sub(providerNet).round();
    providerRetainedCod = providerCash.sub(codDue).round().toNumber();
  }

  // 10. Platform Gig-Worker Welfare Levy (e.g., Karnataka)
  // CRITICAL: This is a PLATFORM EXPENSE, NOT a deduction from provider earnings!
  let platformGigLevy: SettlementCalculationResult['platformGigLevy'] = null;
  if (input.gigWelfareRule) {
    const rawLevy = Money.percentage(gross, input.gigWelfareRule.ratePct);
    let finalLevyAmount = rawLevy.toNumber();
    if (input.gigWelfareRule.capAmountPerPayout !== undefined) {
      finalLevyAmount = Math.min(finalLevyAmount, input.gigWelfareRule.capAmountPerPayout);
    }
    platformGigLevy = {
      state: input.gigWelfareRule.state,
      amount: Money.from(finalLevyAmount).round().toNumber(),
      isPlatformExpense: true,
    };
  }

  return {
    grossAmount: gross.toNumber(),
    serviceGstAmount: serviceGst.toNumber(),
    platformFeeInclusive: feeIncl.toNumber(),
    platformFeeBase: feeBase.toNumber(),
    platformFeeGst: feeGst.toNumber(),
    commissionAmount: commission.toNumber(),
    gstOnCommission: gstOnCommission.toNumber(),
    tdsAmount: tds.toNumber(),
    tcsAmount: tcs.toNumber(),
    providerNet: providerNet.toNumber(),
    customerTotalAmount: customerTotal.toNumber(),
    netPayableToProvider: netPayable.toNumber(),
    codDueAmount: codDue.toNumber(),
    providerRetainedCod,
    platformGigLevy,
    explainability: {
      taxRegime: input.taxRegime,
      tdsRatePct: effectiveTdsRatePct,
      tcsRatePct: effectiveTcsRatePct,
      isPanMissing,
      isTdsExemptThreshold,
      note: `TDS @ ${effectiveTdsRatePct}% (${isPanMissing ? 'No PAN 5%' : 'Standard 0.1%'}), Service GST @ ${svcGstPct}% (${input.taxRegime}), TCS @ ${effectiveTcsRatePct}%`,
    },
  };
}

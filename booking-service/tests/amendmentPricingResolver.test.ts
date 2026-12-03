/**
 * amendmentPricingResolver.test.ts — Gate 4A amendment-only pricing.
 *
 * These are the money tests. They lock in the guarantees the brief demands:
 *   * The full separated breakdown (service taxable value, service GST,
 *     customer platform fee, GST on that fee, commission, GST on commission,
 *     provider net, final customer payable) is produced by the SAME canonical
 *     decimal engine the live settlement uses (calculateSettlement), so there
 *     is exactly one definition of these numbers.
 *   * Tax rates are CONFIGURABLE and PER-REGIME. A universal 18% is never
 *     applied: SECTION_9_5_ECO charges 5% service GST and 0% GST-on-commission;
 *     a provider-supply regime differs; an override changes the number AND the
 *     recorded source/version.
 *   * Every rate carries provenance (fee_rules version / membership / env /
 *     default-regime) so a snapshot can prove WHICH configuration produced it.
 *   * fail-CLOSED: an unconfigured commission or platform fee throws rather
 *     than silently defaulting to the legacy 15% / ₹49 constants.
 */
import {
  resolveTaxRates,
  resolveAmendmentRates,
  AmendmentPricingConfigError,
  type FeeRule,
} from '../src/services/amendmentPricing/amendmentPricingConfig';
import {
  computeAmendmentBreakdown,
  computeRepricingDelta,
} from '../src/services/amendmentPricing/amendmentPricingResolver';
import type { ResolvedRateConfig } from '../src/services/amendmentPricing/amendmentPricingConfig';

const rule = (over: Partial<FeeRule>): FeeRule => ({
  id: 'r-' + Math.random().toString(36).slice(2),
  rule_key: 'rk-1',
  version: 3,
  fee_type: 'COMMISSION',
  charged_to: 'PROVIDER',
  ladder_level: 9,
  calc_method: 'PERCENT',
  percent_value: 12,
  effective_range: { start: '2000-01-01T00:00:00Z', end: null },
  ...over,
} as FeeRule);

const provider = { isPanVerified: true, isGstRegistered: false };

describe('resolveTaxRates — configurable per-regime, never a blanket 18%', () => {
  afterEach(() => {
    delete process.env.AMENDMENT_TAX_RATES;
    delete process.env.AMENDMENT_TAX_CONFIG_VERSION;
  });

  it('SECTION_9_5_ECO => 5% service GST, 0% GST-on-commission (NOT 18 everywhere)', () => {
    const t = resolveTaxRates('SECTION_9_5_ECO');
    expect(t.serviceGstRatePct).toBe(5);
    expect(t.gstRateOnCommissionPct).toBe(0);
    expect(t.source).toBe('default_regime');
    expect(t.version).toBeTruthy();
  });

  it('provider-supply regimes carry commission-supply GST and differ from ECO', () => {
    const ps = resolveTaxRates('PROVIDER_SUPPLY');
    expect(ps.serviceGstRatePct).toBe(0);
    expect(ps.gstRateOnCommissionPct).toBe(18);
    expect(resolveTaxRates('EXEMPT').gstRateOnCommissionPct).toBe(0);
  });

  it('an env override changes the rate AND records source=env_override with a versioned id', () => {
    process.env.AMENDMENT_TAX_RATES = JSON.stringify({ SECTION_9_5_ECO: { serviceGst: 3, commissionGst: 0 } });
    process.env.AMENDMENT_TAX_CONFIG_VERSION = 'tax-signed-2027-01';
    const t = resolveTaxRates('SECTION_9_5_ECO');
    expect(t.serviceGstRatePct).toBe(3);
    expect(t.source).toBe('env_override');
    expect(t.version).toBe('tax-signed-2027-01');
  });

  it('malformed env JSON is ignored (never silently changes money); falls back to the versioned default table', () => {
    process.env.AMENDMENT_TAX_RATES = '{ not json ';
    const t = resolveTaxRates('SECTION_9_5_ECO');
    expect(t.serviceGstRatePct).toBe(5);
    expect(t.source).toBe('default_regime');
  });

  it('FAIL-CLOSED: an unknown regime throws TAX_REGIME_NOT_CONFIGURED instead of inheriting ECO rates', () => {
    expect(() => resolveTaxRates('MYSTERY_REGIME' as any)).toThrow(AmendmentPricingConfigError);
    try {
      resolveTaxRates('MYSTERY_REGIME' as any);
    } catch (e: any) {
      expect(e.code).toBe('TAX_REGIME_NOT_CONFIGURED');
    }
  });

  it('an env override whose values are all non-numeric does not claim env provenance', () => {
    process.env.AMENDMENT_TAX_RATES = JSON.stringify({ SECTION_9_5_ECO: { serviceGst: 'abc', commissionGst: null } });
    const t = resolveTaxRates('SECTION_9_5_ECO');
    expect(t.serviceGstRatePct).toBe(5);           // default table value...
    expect(t.source).toBe('default_regime');       // ...with honest provenance
  });
});

describe('resolveAmendmentRates — fee_rules first, provenance recorded, fail-closed', () => {
  afterEach(() => {
    delete process.env.AMENDMENT_PLATFORM_FEE_INCL;
  });

  it('resolves commission + platform fee from fee_rules and records the rule versions', async () => {
    const rules: FeeRule[] = [
      rule({ fee_type: 'COMMISSION', charged_to: 'PROVIDER', calc_method: 'PERCENT', percent_value: 12, version: 4 }),
      rule({ fee_type: 'CUSTOMER_FEE', charged_to: 'CUSTOMER', calc_method: 'FLAT', flat_amount_paise: 4900, percent_value: 0, version: 7 }),
    ];
    const rates = await resolveAmendmentRates({
      taxRegime: 'SECTION_9_5_ECO',
      feeScope: { providerId: 'p-1', subserviceId: 'sub-1', categoryId: 'c-1', cityId: 'city-1' },
      grossServiceValue: 1000,
      membershipCommissionPct: 15,
      loadActiveFeeRules: async () => rules,
      at: new Date(),
    });
    expect(rates.commissionPct).toBe(12);
    expect(rates.config.commissionRuleSource).toBe('fee_rules');
    expect(rates.config.commissionRuleVersion).toBe(4);
    expect(rates.platformFeeInclusive).toBe(49);
    expect(rates.config.platformFeeSource).toBe('fee_rules');
    expect(rates.config.platformFeeRuleVersion).toBe(7);
  });

  it('falls back to membership commission when no fee rule resolves', async () => {
    process.env.AMENDMENT_PLATFORM_FEE_INCL = '49';
    const rates = await resolveAmendmentRates({
      taxRegime: 'SECTION_9_5_ECO',
      feeScope: { providerId: 'p-1' },
      grossServiceValue: 1000,
      membershipCommissionPct: 15,
      loadActiveFeeRules: async () => [],
      at: new Date(),
    });
    expect(rates.commissionPct).toBe(15);
    expect(rates.config.commissionRuleSource).toBe('membership');
    expect(rates.config.commissionRuleVersion).toBeNull();
  });

  it('FAIL-CLOSED: no commission rule and no membership commission throws (never invents a rate)', async () => {
    process.env.AMENDMENT_PLATFORM_FEE_INCL = '49';
    await expect(resolveAmendmentRates({
      taxRegime: 'SECTION_9_5_ECO',
      feeScope: { providerId: 'p-1' },
      grossServiceValue: 1000,
      membershipCommissionPct: null,
      loadActiveFeeRules: async () => [],
      at: new Date(),
    })).rejects.toBeInstanceOf(AmendmentPricingConfigError);
  });

  it('FAIL-CLOSED: unconfigured platform fee throws instead of defaulting to the legacy ₹49', async () => {
    delete process.env.AMENDMENT_PLATFORM_FEE_INCL;
    await expect(resolveAmendmentRates({
      taxRegime: 'SECTION_9_5_ECO',
      feeScope: {},
      grossServiceValue: 1000,
      membershipCommissionPct: 15,
      loadActiveFeeRules: async () => [],
      at: new Date(),
    })).rejects.toMatchObject({ code: 'PLATFORM_FEE_NOT_CONFIGURED' });
  });
});

describe('computeAmendmentBreakdown — canonical decimal breakdown, versioned', () => {
  const ecoRates: ResolvedRateConfig = {
    taxRegime: 'SECTION_9_5_ECO',
    serviceGstRatePct: 5,
    gstRateOnCommissionPct: 0,
    commissionPct: 15,
    platformFeeInclusive: 49,
    statutoryRates: {},
    config: {
      taxConfigVersion: 'v1', taxConfigSource: 'default_regime',
      commissionRuleVersion: 4, commissionRuleSource: 'fee_rules',
      platformFeeRuleVersion: 7, platformFeeSource: 'fee_rules',
    },
  };

  it('produces all eight components with correct decimal math (₹1000 ECO, 15%, ₹49 fee)', () => {
    const b = computeAmendmentBreakdown({ grossServiceValue: 1000, rates: ecoRates, provider, paymentType: 'online' });
    expect(b.serviceTaxableValue).toBe(1000);        // 1
    expect(b.serviceGst).toBe(50);                    // 2  (5% of 1000)
    expect(b.platformFee).toBe(49);                   // 3
    expect(b.platformFeeBase).toBe(41.53);            //    (49 / 1.18)
    expect(b.platformFeeGst).toBe(7.47);              // 4
    expect(b.commission).toBe(150);                   // 5  (15% of 1000)
    expect(b.gstOnCommission).toBe(0);                // 6  (ECO => 0, NOT 18)
    expect(b.providerNet).toBe(849);                  // 7  (1000 - 150 - 1 tds)
    expect(b.customerFinalPayable).toBe(1099);        // 8  (1000 + 50 + 49)
  });

  it('carries the configuration provenance onto the breakdown for versioned audit', () => {
    const b = computeAmendmentBreakdown({ grossServiceValue: 1000, rates: ecoRates, provider, paymentType: 'online' });
    expect(b.config.commissionRuleVersion).toBe(4);
    expect(b.config.commissionRuleSource).toBe('fee_rules');
    expect(b.config.platformFeeRuleVersion).toBe(7);
    expect(b.config.taxRegime).toBe('SECTION_9_5_ECO');
    expect(b.inputs.rounding).toBe('ROUND_HALF_UP@2dp');
    expect(b.inputs.decimalSource).toContain('decimal');
  });

  it('provider-supply regime applies GST on commission (configurable), unlike ECO', () => {
    const ps: ResolvedRateConfig = { ...ecoRates, taxRegime: 'PROVIDER_SUPPLY', serviceGstRatePct: 0, gstRateOnCommissionPct: 18 };
    const b = computeAmendmentBreakdown({ grossServiceValue: 1000, rates: ps, provider, paymentType: 'online' });
    expect(b.serviceGst).toBe(0);
    expect(b.gstOnCommission).toBe(27);   // 18% of the 150 commission
  });

  it('decimal, not float: a ₹0.055 rounding boundary rounds half-up to 2dp', () => {
    const b = computeAmendmentBreakdown({ grossServiceValue: '1.10', rates: { ...ecoRates, commissionPct: 5 }, provider, paymentType: 'online' });
    // 5% of 1.10 = 0.055 -> ROUND_HALF_UP -> 0.06
    expect(b.commission).toBeCloseTo(0.06, 2);
  });
});

describe('computeRepricingDelta — direction drives the Gate 4A financial gate', () => {
  it('increase', () => {
    const d = computeRepricingDelta({ currentCustomerPayable: 600, proposedCustomerPayable: 800, currentProviderNet: 500, proposedProviderNet: 680 });
    expect(d.direction).toBe('increase');
    expect(d.customerPayableDelta).toBe(200);
    expect(d.providerNetDelta).toBe(180);
  });
  it('decrease', () => {
    const d = computeRepricingDelta({ currentCustomerPayable: 600, proposedCustomerPayable: 400, currentProviderNet: 500, proposedProviderNet: 340 });
    expect(d.direction).toBe('decrease');
    expect(d.customerPayableDelta).toBe(-200);
  });
  it('zero', () => {
    const d = computeRepricingDelta({ currentCustomerPayable: 600, proposedCustomerPayable: 600, currentProviderNet: 500, proposedProviderNet: 500 });
    expect(d.direction).toBe('zero');
    expect(d.customerPayableDelta).toBe(0);
  });
});

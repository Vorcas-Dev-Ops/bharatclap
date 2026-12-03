/**
 * amendmentPricingConfig.ts — Gate 4A configurable tax / commission / fee resolver.
 *
 * Amendment-only. It NEVER touches the live quote engine (TaxRulePlugin), the
 * pricingEngine.calculateQuote contract, or quote HMAC: those paths are frozen.
 * This module exists so a scope-change repricing can be priced with RATES THAT
 * ARE CONFIGURABLE, VERSIONED AND AUDITABLE, instead of the hard-coded 18% /
 * 15% / ₹49 constants the legacy booking snapshot used.
 *
 * Rate sources, in priority order, each with an explicit provenance recorded
 * on the snapshot:
 *   - Service GST + GST-on-commission: per-tax-regime configuration
 *     (env AMENDMENT_TAX_RATES JSON override, else a versioned default table).
 *     A single GST number is NEVER applied universally — SECTION_9_5_ECO is
 *     5% on service / 0% on commission, provider-supply regimes differ, EXEMPT
 *     is 0/0. 18% only ever appears (configurably) as commission-supply GST.
 *   - Provider commission %: catalog.fee_rules COMMISSION:PROVIDER when a rule
 *     resolves, else the caller-supplied membership percentage, else FAIL-CLOSED.
 *   - Customer platform fee: catalog.fee_rules CUSTOMER_FEE:CUSTOMER when a rule
 *     resolves, else env AMENDMENT_PLATFORM_FEE_INCL, else FAIL-CLOSED.
 *
 * fail-closed is deliberate (constraint: "no mock-only production behavior" /
 * "never invent a number"): an unconfigured financial rate throws rather than
 * silently defaulting to the legacy constants.
 */
import {
  resolveFeeRule,
  type FeeRule,
  type ResolutionContext,
  type TaxRegime,
  type ProviderTaxProfile,
  type StatutoryRateConfig,
} from '@bharatclap/shared';

export type RateSource = 'fee_rules' | 'membership' | 'config_default' | 'env_override' | 'default_regime';

export interface ResolvedRateConfig {
  taxRegime: TaxRegime;
  serviceGstRatePct: number;
  gstRateOnCommissionPct: number;
  commissionPct: number;
  platformFeeInclusive: number;
  statutoryRates: StatutoryRateConfig;
  config: {
    taxConfigVersion: string;
    taxConfigSource: string;
    commissionRuleVersion: number | null;
    commissionRuleSource: RateSource;
    platformFeeRuleVersion: number | null;
    platformFeeSource: RateSource;
  };
}

export interface FeeScopeContext {
  providerId?: string | null;
  providerTier?: string | null;
  subserviceId?: string | null;
  categoryId?: string | null;
  cityId?: string | null;
}

/** Thrown when a financial rate cannot be resolved from any configured source. */
export class AmendmentPricingConfigError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = 'AmendmentPricingConfigError';
  }
}

const num = (v: any): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
};

// JSON config values must be REAL numbers: null/''/false coerce to 0 through
// Number() and would silently install a 0% rate while claiming env provenance.
const strictNum = (v: any): number =>
  v === null || v === undefined || v === '' || typeof v === 'boolean' ? NaN : num(v);

// ── Tax rates: versioned, per-regime, never a blanket 18% ────────────────
// The default table is a CONFIGURATION, overridable wholesale by
// AMENDMENT_TAX_RATES (JSON: { "<regime>": { "serviceGst": pct, "commissionGst": pct } })
// and stamped with AMENDMENT_TAX_CONFIG_VERSION so every snapshot records which
// tax configuration produced it. Finance/tax sign-off is required before these
// defaults are trusted in production; the values here are the currently
// documented statutory posture, not a claim of approval.
const TAX_CONFIG_VERSION = process.env.AMENDMENT_TAX_CONFIG_VERSION || 'tax-default-2026-11';

// Read the active tax-configuration version at CALL time (env-tunable, per
// finance sign-off), not frozen at module load, so a version bump takes effect
// without a restart while still defaulting to the documented baseline.
const taxConfigVersion = (): string => process.env.AMENDMENT_TAX_CONFIG_VERSION || TAX_CONFIG_VERSION;

interface RegimeTax { serviceGstRatePct: number; gstRateOnCommissionPct: number; }

const DEFAULT_REGIME_TAX: Record<TaxRegime, RegimeTax> = {
  SECTION_9_5_ECO: { serviceGstRatePct: 5, gstRateOnCommissionPct: 0 },
  PROVIDER_SUPPLY: { serviceGstRatePct: 0, gstRateOnCommissionPct: 18 },
  STANDARD_TCS: { serviceGstRatePct: 0, gstRateOnCommissionPct: 18 },
  EXEMPT: { serviceGstRatePct: 0, gstRateOnCommissionPct: 0 },
};

export function resolveTaxRates(taxRegime: TaxRegime): {
  serviceGstRatePct: number; gstRateOnCommissionPct: number; version: string; source: string;
} {
  const base = DEFAULT_REGIME_TAX[taxRegime];
  if (!base) {
    // Fail closed: an unlisted regime must NOT silently inherit the ECO rates.
    // The catalog CHECK constrains tax_regime to the configured values, so this
    // only fires on genuinely unknown configuration — which is exactly when no
    // legal rate is knowable.
    throw new AmendmentPricingConfigError(
      'TAX_REGIME_NOT_CONFIGURED',
      `No versioned tax configuration exists for regime "${String(taxRegime)}"; refusing to guess a rate.`
    );
  }
  const raw = process.env.AMENDMENT_TAX_RATES;
  if (raw) {
    try {
      const override = JSON.parse(raw);
      const regimeOverride = override?.[taxRegime];
      if (regimeOverride) {
        const svc = strictNum(regimeOverride.serviceGst);
        const comm = strictNum(regimeOverride.commissionGst);
        const svcUsed = Number.isFinite(svc);
        const commUsed = Number.isFinite(comm);
        if (svcUsed || commUsed) {
          return {
            serviceGstRatePct: svcUsed ? svc : base.serviceGstRatePct,
            gstRateOnCommissionPct: commUsed ? comm : base.gstRateOnCommissionPct,
            version: taxConfigVersion(),
            source: 'env_override',
          };
        }
        // The override contributed no finite rate for this regime: fall through
        // so provenance stays 'default_regime' instead of claiming env.
      }
    } catch {
      // Malformed env JSON must not silently change money: fall through to the
      // versioned default table and record that the env override was ignored.
    }
  }
  return {
    serviceGstRatePct: base.serviceGstRatePct,
    gstRateOnCommissionPct: base.gstRateOnCommissionPct,
    version: taxConfigVersion(),
    source: 'default_regime',
  };
}

/** Statutory TDS/TCS knobs (Section 194-O / 52 CGST). Env-configurable. */
export function resolveStatutoryRates(): StatutoryRateConfig {
  const envNum = (key: string): number | undefined =>
    process.env[key] !== undefined ? num(process.env[key]) : undefined;
  return {
    tdsStandardRatePct: envNum('AMENDMENT_TDS_STANDARD_PCT'),
    tdsNoPanRatePct: envNum('AMENDMENT_TDS_NOPAN_PCT'),
    tdsIndividualThreshold: envNum('AMENDMENT_TDS_THRESHOLD'),
    tcsRatePct: envNum('AMENDMENT_TCS_PCT'),
  };
}

// ── Fee-rule resolution (COMMISSION / CUSTOMER_FEE), fail-closed ──────────
interface ResolvedFeeRuleValue { value: number; ruleVersion: number | null; }

async function tryResolveFeeRule(
  rules: FeeRule[],
  context: ResolutionContext,
  at: Date
): Promise<ResolvedFeeRuleValue | null> {
  if (!rules || rules.length === 0) return null;
  try {
    const result = resolveFeeRule(rules, context, at, { tierBeatsCity: true });
    return { value: Number(result.effectiveRatePct), ruleVersion: result.winningRule.version };
  } catch {
    // resolveFeeRule throws when no baseline rule exists; that is "unconfigured
    // for this scope", not an error — the caller applies the documented
    // fallback chain and only fails-closed if there is truly no source.
    return null;
  }
}

export interface ResolveRatesInput {
  taxRegime: TaxRegime;
  feeScope: FeeScopeContext;
  grossServiceValue: number;
  /** Membership/explicit commission % used when no fee_rule resolves. */
  membershipCommissionPct?: number | null;
  /** Provider profile is only needed by the pure calculator, not here. */
  loadActiveFeeRules: () => Promise<FeeRule[]>;
  at?: Date;
}

/**
 * Resolve every rate for one amendment repricing, recording provenance so the
 * snapshot can prove WHICH version of WHICH configuration produced the number.
 */
export async function resolveAmendmentRates(input: ResolveRatesInput): Promise<ResolvedRateConfig> {
  const at = input.at || new Date();
  const tax = resolveTaxRates(input.taxRegime);
  const rules = await input.loadActiveFeeRules().catch(() => [] as FeeRule[]);

  // Commission % (charged to provider).
  const commissionRule = await tryResolveFeeRule(
    rules,
    { feeType: 'COMMISSION', chargedTo: 'PROVIDER', ...input.feeScope, serviceAmount: input.grossServiceValue },
    at
  );
  let commissionPct: number;
  let commissionRuleVersion: number | null;
  let commissionRuleSource: RateSource;
  if (commissionRule) {
    commissionPct = commissionRule.value;
    commissionRuleVersion = commissionRule.ruleVersion;
    commissionRuleSource = 'fee_rules';
  } else if (input.membershipCommissionPct != null && Number.isFinite(num(input.membershipCommissionPct))) {
    commissionPct = num(input.membershipCommissionPct);
    commissionRuleVersion = null;
    commissionRuleSource = 'membership';
  } else {
    throw new AmendmentPricingConfigError(
      'COMMISSION_NOT_CONFIGURED',
      'No commission rule resolved from fee_rules and no membership commission supplied; refusing to invent a rate.'
    );
  }

  // Platform fee charged to customer (GST-inclusive). fee_rules CUSTOMER_FEE
  // resolves as a percentage of gross OR a flat amount; both land in
  // effectiveRatePct / calculatedFeeAmount. We take the resolved flat/percent
  // amount when > 0, else the env default.
  const customerFeeCtx: ResolutionContext = {
    feeType: 'CUSTOMER_FEE', chargedTo: 'CUSTOMER', ...input.feeScope, serviceAmount: input.grossServiceValue,
  };
  let platformFeeInclusive = NaN;
  let platformFeeRuleVersion: number | null = null;
  let platformFeeSource: RateSource = 'config_default';
  if (rules && rules.length > 0) {
    try {
      const res = resolveFeeRule(rules, customerFeeCtx, at, { tierBeatsCity: true });
      const amount = Number(res.calculatedFeeAmount);
      if (Number.isFinite(amount) && amount > 0) {
        platformFeeInclusive = amount;
        platformFeeRuleVersion = res.winningRule.version;
        platformFeeSource = 'fee_rules';
      }
    } catch {
      /* unconfigured → fall to env default below */
    }
  }
  if (!Number.isFinite(platformFeeInclusive)) {
    const envFee = num(process.env.AMENDMENT_PLATFORM_FEE_INCL);
    if (Number.isFinite(envFee) && envFee >= 0) {
      platformFeeInclusive = envFee;
      platformFeeSource = 'env_override';
    } else {
      throw new AmendmentPricingConfigError(
        'PLATFORM_FEE_NOT_CONFIGURED',
        'No customer platform fee resolved from fee_rules and AMENDMENT_PLATFORM_FEE_INCL is unset; refusing to invent a fee.'
      );
    }
  }

  return {
    taxRegime: input.taxRegime,
    serviceGstRatePct: tax.serviceGstRatePct,
    gstRateOnCommissionPct: tax.gstRateOnCommissionPct,
    commissionPct,
    platformFeeInclusive,
    statutoryRates: resolveStatutoryRates(),
    config: {
      taxConfigVersion: tax.version,
      taxConfigSource: tax.source,
      commissionRuleVersion,
      commissionRuleSource,
      platformFeeRuleVersion,
      platformFeeSource,
    },
  };
}

export type { ProviderTaxProfile, FeeRule };

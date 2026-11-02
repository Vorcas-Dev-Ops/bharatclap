// ponytail: Authoritative 9-Level Fee Resolver Engine (Unified Fee Rules Admin Spec)
import { Money } from './money';

export type FeeType = 'COMMISSION' | 'CUSTOMER_FEE' | 'SURGE' | 'CANCELLATION';
export type ChargedTo = 'PROVIDER' | 'CUSTOMER';
export type CalcMethod = 'PERCENT' | 'FLAT' | 'PERCENT_PLUS_FLAT' | 'TIERED';

export interface FeeRuleRange {
  start: Date | string;
  end?: Date | string | null;
}

export interface FeeRule {
  id: string;
  rule_key: string;
  version: number;
  fee_type: FeeType;
  charged_to: ChargedTo;
  provider_id?: string | null;
  provider_tier?: string | null;
  subservice_id?: string | null;
  category_id?: string | null;
  city_id?: string | null;
  city?: string | null;
  ladder_level: number;
  calc_method: CalcMethod;
  percent_value?: number | null;
  flat_amount_paise?: number | null;
  min_amount_paise?: number | null;
  max_amount_paise?: number | null;
  effective_range: FeeRuleRange;
  scope_hash?: string;
}

export interface ResolutionContext {
  feeType: FeeType;
  chargedTo: ChargedTo;
  providerId?: string | null;
  providerTier?: string | null;
  subserviceId?: string | null;
  categoryId?: string | null;
  cityId?: string | null;
  city?: string | null;
  serviceAmount?: number; // Amount in INR
}

export interface ResolutionOptions {
  tierBeatsCity?: boolean; // Confirmed BharatClap Default: true (Provider Tier beats City)
}

export interface LadderTraceStep {
  level: number;
  scopeName: string;
  status: 'MATCHED' | 'SKIPPED' | 'NOT_APPLICABLE' | 'OUTSIDE_TIME_RANGE';
  matchedRuleId?: string;
  ruleKey?: string;
  version?: number;
  rate?: string;
  note: string;
}

export interface FeeResolutionResult {
  winningRule: FeeRule;
  ladderLevel: number;
  effectiveRatePct: number;
  calculatedFeeAmount: number;
  resolvedAt: Date;
  ladderTrace: LadderTraceStep[];
}

/**
 * Canonicalizes city names (e.g. Bangalore -> bengaluru, Bombay -> mumbai) as helper
 */
export function canonicalizeCity(city?: string | null): string | null {
  if (!city) return null;
  const trimmed = city.trim().toLowerCase();
  if (trimmed === 'bangalore' || trimmed === 'blr' || trimmed === 'bengaluru') return 'bengaluru';
  if (trimmed === 'bombay' || trimmed === 'mumbai') return 'mumbai';
  if (trimmed === 'calcutta' || trimmed === 'kolkata') return 'kolkata';
  if (trimmed === 'madras' || trimmed === 'chennai') return 'chennai';
  return trimmed;
}

/**
 * Computes deterministic scope hash matching the database STORED generated column:
 * fee_type || ':' || charged_to || ':' || COALESCE(provider_id::text, '*') || ':' || UPPER(COALESCE(provider_tier, '*')) || ':' || COALESCE(subservice_id::text, '*') || ':' || COALESCE(category_id::text, '*') || ':' || COALESCE(city_id::text, '*')
 */
export function computeScopeHash(rule: {
  feeType: FeeType;
  chargedTo: ChargedTo;
  providerId?: string | null;
  providerTier?: string | null;
  subserviceId?: string | null;
  categoryId?: string | null;
  cityId?: string | null;
}): string {
  const parts = [
    rule.feeType,
    rule.chargedTo,
    rule.providerId || '*',
    rule.providerTier?.toUpperCase() || '*',
    rule.subserviceId || '*',
    rule.categoryId || '*',
    rule.cityId || '*',
  ];
  return parts.join(':');
}

/**
 * Returns candidate scope_hash strings to query via PostgreSQL GiST index:
 * SELECT * FROM catalog.fee_rules WHERE scope_hash = ANY($candidates) AND effective_range @> $at
 * ponytail: Reuses GiST exclusion index for single sub-millisecond query plan.
 */
export function getCandidateScopeHashes(context: ResolutionContext): string[] {
  const { feeType, chargedTo, providerId, providerTier, subserviceId, categoryId, cityId } = context;
  const hashes: string[] = [];

  // Level 1: Provider + Subservice
  if (providerId && subserviceId) {
    hashes.push(computeScopeHash({ feeType, chargedTo, providerId, subserviceId }));
  }
  // Level 2: Provider (All Subservices)
  if (providerId) {
    hashes.push(computeScopeHash({ feeType, chargedTo, providerId }));
  }
  // Level 3: Provider Tier + Subservice
  if (providerTier && subserviceId) {
    hashes.push(computeScopeHash({ feeType, chargedTo, providerTier, subserviceId }));
  }
  // Level 4: Subservice + City
  if (subserviceId && cityId) {
    hashes.push(computeScopeHash({ feeType, chargedTo, subserviceId, cityId }));
  }
  // Level 5: Subservice (All Cities)
  if (subserviceId) {
    hashes.push(computeScopeHash({ feeType, chargedTo, subserviceId }));
  }
  // Level 6: Category + City
  if (categoryId && cityId) {
    hashes.push(computeScopeHash({ feeType, chargedTo, categoryId, cityId }));
  }
  // Level 7: Category (All Cities)
  if (categoryId) {
    hashes.push(computeScopeHash({ feeType, chargedTo, categoryId }));
  }
  // Level 8: City Only
  if (cityId) {
    hashes.push(computeScopeHash({ feeType, chargedTo, cityId }));
  }
  // Level 9: Global Baseline (Always included)
  hashes.push(computeScopeHash({ feeType, chargedTo }));

  return Array.from(new Set(hashes));
}

/**
 * Validates and verifies if a given timestamp `at` falls within the rule's effective range [start, end)
 */
export function isRuleActiveAt(range: FeeRuleRange, at: Date): boolean {
  const atTime = at.getTime();
  const startTime = new Date(range.start).getTime();
  if (isNaN(startTime)) {
    throw new Error(`[FeeResolver] Malformed effective range: invalid start date (${range.start})`);
  }

  if (range.end) {
    const endTime = new Date(range.end).getTime();
    if (isNaN(endTime)) {
      throw new Error(`[FeeResolver] Malformed effective range: invalid end date (${range.end})`);
    }
    if (startTime >= endTime) {
      throw new Error(`[FeeResolver] Malformed effective range: start (${range.start}) must be strictly before end (${range.end})`);
    }
    if (atTime >= endTime) return false;
  }

  return atTime >= startTime;
}

function getLadderDefinitions(tierBeatsCity: boolean = true) {
  const tierSubservice = {
    level: tierBeatsCity ? 3 : 4,
    scopeName: 'Provider Tier + Subservice',
    isMatch: (r: FeeRule, ctx: ResolutionContext) =>
      Boolean(ctx.providerTier && ctx.subserviceId &&
        r.provider_tier?.toUpperCase() === ctx.providerTier.toUpperCase() &&
        r.subservice_id === ctx.subserviceId &&
        !r.provider_id),
  };

  const matchesCity = (r: FeeRule, ctx: ResolutionContext) =>
    Boolean((ctx.cityId && r.city_id === ctx.cityId) || (ctx.city && r.city && canonicalizeCity(r.city) === canonicalizeCity(ctx.city)));

  const subserviceCity = {
    level: tierBeatsCity ? 4 : 3,
    scopeName: 'Subservice + City',
    isMatch: (r: FeeRule, ctx: ResolutionContext) =>
      Boolean(ctx.subserviceId && (ctx.cityId || ctx.city) &&
        r.subservice_id === ctx.subserviceId &&
        matchesCity(r, ctx) &&
        !r.provider_id && !r.provider_tier),
  };

  const middle = tierBeatsCity ? [tierSubservice, subserviceCity] : [subserviceCity, tierSubservice];

  return [
    {
      level: 1,
      scopeName: 'Provider + Subservice',
      isMatch: (r: FeeRule, ctx: ResolutionContext) =>
        Boolean(ctx.providerId && ctx.subserviceId &&
          r.provider_id === ctx.providerId &&
          r.subservice_id === ctx.subserviceId),
    },
    {
      level: 2,
      scopeName: 'Provider (All Subservices)',
      isMatch: (r: FeeRule, ctx: ResolutionContext) =>
        Boolean(ctx.providerId &&
          r.provider_id === ctx.providerId &&
          !r.subservice_id),
    },
    ...middle,
    {
      level: 5,
      scopeName: 'Subservice (All Cities)',
      isMatch: (r: FeeRule, ctx: ResolutionContext) =>
        Boolean(ctx.subserviceId &&
          r.subservice_id === ctx.subserviceId &&
          !r.city_id && !r.city && !r.provider_id && !r.provider_tier),
    },
    {
      level: 6,
      scopeName: 'Category + City',
      isMatch: (r: FeeRule, ctx: ResolutionContext) =>
        Boolean(ctx.categoryId && (ctx.cityId || ctx.city) &&
          r.category_id === ctx.categoryId &&
          matchesCity(r, ctx) &&
          !r.subservice_id && !r.provider_id && !r.provider_tier),
    },
    {
      level: 7,
      scopeName: 'Category (All Cities)',
      isMatch: (r: FeeRule, ctx: ResolutionContext) =>
        Boolean(ctx.categoryId &&
          r.category_id === ctx.categoryId &&
          !r.city_id && !r.city && !r.subservice_id && !r.provider_id && !r.provider_tier),
    },
    {
      level: 8,
      scopeName: 'City Only',
      isMatch: (r: FeeRule, ctx: ResolutionContext) =>
        Boolean((ctx.cityId || ctx.city) &&
          matchesCity(r, ctx) &&
          !r.category_id && !r.subservice_id && !r.provider_id && !r.provider_tier),
    },
    {
      level: 9,
      scopeName: 'Global Baseline',
      isMatch: (r: FeeRule) =>
        !r.city_id && !r.city && !r.category_id && !r.subservice_id && !r.provider_id && !r.provider_tier,
    },
  ];
}

/**
 * Deterministically resolves the winning fee rule across the 9 ladder levels for a given booking confirmation time `at`
 */
export function resolveFeeRule(
  rules: FeeRule[],
  context: ResolutionContext,
  at: Date = new Date(),
  options: ResolutionOptions = {}
): FeeResolutionResult {
  const tierBeatsCity = options.tierBeatsCity ?? true;
  const ladderDefs = getLadderDefinitions(tierBeatsCity);

  // Filter candidates matching feeType and chargedTo
  const candidates = rules.filter(
    (r) => r.fee_type === context.feeType && r.charged_to === context.chargedTo
  );

  const ladderTrace: LadderTraceStep[] = [];
  let winningRule: FeeRule | null = null;
  let winningLevel = 9;

  for (const def of ladderDefs) {
    if (winningRule) {
      ladderTrace.push({
        level: def.level,
        scopeName: def.scopeName,
        status: 'SKIPPED',
        note: `Skipped: Higher precedence level ${winningLevel} already won`,
      });
      continue;
    }

    // Find candidate matching this ladder definition by scope criteria
    const matchingCandidates = candidates.filter((r) => def.isMatch(r, context));

    if (matchingCandidates.length === 0) {
      ladderTrace.push({
        level: def.level,
        scopeName: def.scopeName,
        status: 'NOT_APPLICABLE',
        note: 'No rule configured for this scope',
      });
      continue;
    }

    // Check time range validity against explicit `at` timestamp
    const activeRule = matchingCandidates.find((r) => isRuleActiveAt(r.effective_range, at));

    if (!activeRule) {
      ladderTrace.push({
        level: def.level,
        scopeName: def.scopeName,
        status: 'OUTSIDE_TIME_RANGE',
        note: `Rule exists (${matchingCandidates[0].rule_key}) but not active at confirmation time ${at.toISOString()}`,
      });
      continue;
    }

    // Found active winning rule at this level!
    winningRule = activeRule;
    winningLevel = def.level;

    ladderTrace.push({
      level: def.level,
      scopeName: def.scopeName,
      status: 'MATCHED',
      matchedRuleId: activeRule.id,
      ruleKey: activeRule.rule_key,
      version: activeRule.version,
      rate: `${activeRule.percent_value ?? 0}%`,
      note: `WINNER: Matched active rule v${activeRule.version} (${activeRule.percent_value}%)`,
    });
  }

  if (!winningRule) {
    throw new Error(
      `[FeeResolver] CRITICAL INVARIANT VIOLATION: No active rule found across all 9 levels for ${context.feeType}:${context.chargedTo} at ${at.toISOString()}. Global baseline row missing.`
    );
  }

  const effectiveRatePct = Number(winningRule.percent_value || 0);
  let calculatedFeeAmount = 0;

  if (context.serviceAmount !== undefined && context.serviceAmount > 0) {
    const gross = Money.from(context.serviceAmount);
    if (winningRule.calc_method === 'PERCENT') {
      calculatedFeeAmount = Money.percentage(gross, effectiveRatePct).toNumber();
    } else if (winningRule.calc_method === 'FLAT' && winningRule.flat_amount_paise) {
      calculatedFeeAmount = Money.from(winningRule.flat_amount_paise / 100).toNumber();
    }
  }

  return {
    winningRule,
    ladderLevel: winningLevel,
    effectiveRatePct,
    calculatedFeeAmount,
    resolvedAt: at,
    ladderTrace,
  };
}

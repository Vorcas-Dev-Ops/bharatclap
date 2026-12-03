export interface PricingContext {
  userId: string;
  items: {
    subserviceId: string;
    quantity: number;
    price: number;
    categoryId?: string;
    /** time_block only — requested job length in minutes (clamped to the model's min/max). */
    durationMinutes?: number;
    /** time_block only — variant/option/addon selections carried from the client. */
    selections?: ItemSelection;
  }[];
  timeSlot?: string; // e.g. "06:00 PM"
  scheduledDate?: Date;
  city?: string;
  couponCode?: string;
}

/** Client's pick within a subservice's pricing model (064 option groups / add-ons). */
export interface ItemSelection {
  variantId?: string;
  /** groupId -> choiceId */
  options?: Record<string, string>;
  addonIds?: string[];
}

/** One explainable item-level quote line. Not HMAC-signed; rule deltas stay in explainabilityTrace. */
export interface QuoteLine {
  source: 'BASE_RATE' | 'OPTION' | 'ADDON';
  label: string;
  refId?: string;
  amount: number;
}

export interface RuleEvaluationResult {
  ruleName: string;
  ruleId?: string;
  pluginType: 'TIME_SLOT' | 'MEMBERSHIP' | 'COUPON' | 'SURGE' | 'HOLIDAY' | 'TAX';
  chargeDelta: number; // + for surcharge/tax, - for discount
  explainabilityText: string;
  rawRuleSnapshot?: any;
}

export interface IPricingRulePlugin {
  name: string;
  priority: number;
  evaluate(context: PricingContext, currentTotal: number): Promise<RuleEvaluationResult | null>;
}

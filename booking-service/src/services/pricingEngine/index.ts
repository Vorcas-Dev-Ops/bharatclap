import crypto from 'crypto';
import { PricingContext, IPricingRulePlugin, RuleEvaluationResult, QuoteLine } from './types';
import { getActiveMembershipFeatures, getCatalogBatch, InternalSubService } from '../../utils/internalApi';
import axios from 'axios';

const CATALOG_SERVICE_URL = process.env.CATALOG_SERVICE_URL || 'http://127.0.0.1:5002';

type ContextItem = PricingContext['items'][number];

const toNum = (v: any): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/**
 * Resolves one time_block item SERVER-SIDE from its 064 pricing model:
 * base = ceil(rate_per_hour * minutes / 60), minutes clamped to [min, max];
 * selected option choices and add-on references contribute price deltas.
 * Returns the effective unit price plus its explainable lines.
 */
export const resolveTimeBlockItem = (
  item: ContextItem,
  sub: InternalSubService
): { price: number; durationMinutes?: number; lines: QuoteLine[] } => {
  const cfg = sub.pricing_config || {};
  const ratePerHour = toNum(cfg.rate_per_hour);
  const min = toNum(cfg.min_minutes);
  const max = toNum(cfg.max_minutes);
  const requested = item.durationMinutes ?? item.price ?? 0;
  let minutes = Math.max(min, Math.min(max, requested));
  if (!Number.isFinite(minutes) || minutes <= 0) minutes = min;

  const base = Math.ceil((ratePerHour * minutes) / 60);
  const lines: QuoteLine[] = [{
    source: 'BASE_RATE',
    label: `${minutes} min @ ₹${ratePerHour}/hr`,
    amount: base,
  }];

  const qty = item.quantity > 1 ? ` x${item.quantity}` : '';
  for (const line of lines) line.amount = Math.round(line.amount * item.quantity);

  // Selected options/add-ons can also extend the job length (scheduling only —
  // the extra time is covered by the option/add-on price, not re-billed here).
  let extraMinutes = 0;
  const sel = item.selections || {};
  for (const group of sub.option_groups || []) {
    const chosenId = sel.options?.[String(group.id)];
    if (!chosenId) continue;
    const choice = (group.choices || []).find((c: any) => String(c.id) === String(chosenId));
    if (!choice) continue;
    const delta = toNum(choice.price_delta) * item.quantity;
    if (delta !== 0) {
      lines.push({ source: 'OPTION', refId: String(choice.id), label: `${group.name}: ${choice.label}${qty}`, amount: delta });
    }
    if (toNum(choice.extra_minutes) > 0) extraMinutes += toNum(choice.extra_minutes);
  }

  for (const addonId of sel.addonIds || []) {
    const addon = (sub.addons || []).find((a: any) => String(a.accessory_id ?? a.id) === String(addonId));
    if (!addon) continue;
    const delta = toNum(addon.price) * item.quantity;
    lines.push({ source: 'ADDON', refId: String(addonId), label: `Add-on: ${addon.name}${qty}`, amount: delta });
    if (toNum(addon.extra_minutes) > 0) extraMinutes += toNum(addon.extra_minutes);
  }

  const price = lines.reduce((acc, l) => acc + l.amount, 0);
  return { price, durationMinutes: minutes + extraMinutes, lines };
};

export class TimeSlotRulePlugin implements IPricingRulePlugin {

  name = 'TimeSlotRulePlugin';
  priority = 100;

  async evaluate(context: PricingContext, currentTotal: number): Promise<RuleEvaluationResult | null> {
    if (!context.timeSlot) return null;

    try {
      const categoryId = context.items[0]?.categoryId || '';
      const subserviceId = context.items[0]?.subserviceId || '';
      const queryParams = new URLSearchParams({
        slotTime: context.timeSlot,
        basePrice: String(currentTotal),
        categoryId,
        subserviceId,
        city: context.city || '',
        date: (context.scheduledDate || new Date()).toISOString()
      });

      const internalKey = process.env.INTERNAL_SERVICE_KEY;
      if (!internalKey) {
        console.error('[TimeSlotRulePlugin] INTERNAL_SERVICE_KEY is not configured');
        return null;
      }

      const res = await axios.post(`${CATALOG_SERVICE_URL}/api/timeslot-rules/admin/simulate`, {
        slotTime: context.timeSlot,
        basePrice: currentTotal,
        categoryId,
        subserviceId,
        city: context.city,
        date: context.scheduledDate
      }, {
        headers: { 'x-internal-service-key': internalKey },
        timeout: 3000
      });

      if (res.status === 200 && res.data?.evaluation) {
        const evalData = res.data.evaluation;
        const netDelta = evalData.netSlotSurcharge || 0;
        if (netDelta === 0 && evalData.appliedRules.length === 0) return null;

        return {
          ruleName: evalData.appliedRules[0]?.ruleName || 'Time Slot Surcharge',
          ruleId: evalData.appliedRules[0]?.ruleId,
          pluginType: 'TIME_SLOT',
          chargeDelta: netDelta,
          explainabilityText: `Time Slot (${context.timeSlot}): ${netDelta >= 0 ? '+' : ''}₹${netDelta}`,
          rawRuleSnapshot: evalData.appliedRules
        };
      }
    } catch (err) {
      console.warn('[TimeSlotRulePlugin] Catalog evaluation failed or fallback engaged:', err);
    }
    return null;
  }
}

export class MembershipRulePlugin implements IPricingRulePlugin {
  name = 'MembershipRulePlugin';
  priority = 80;

  async evaluate(context: PricingContext, currentTotal: number): Promise<RuleEvaluationResult | null> {
    if (!context.userId) return null;

    try {
      const membership = await getActiveMembershipFeatures(context.userId);
      if (membership && membership.discountPercentage > 0) {
        const discountAmount = Math.round((currentTotal * membership.discountPercentage) / 100);
        return {
          ruleName: `Membership Discount (${membership.discountPercentage}%)`,
          pluginType: 'MEMBERSHIP',
          chargeDelta: -discountAmount,
          explainabilityText: `VIP Membership (-${membership.discountPercentage}%): -₹${discountAmount}`,
          rawRuleSnapshot: membership
        };
      }
    } catch (err) {
      console.warn('[MembershipRulePlugin] Failed to fetch membership:', err);
    }
    return null;
  }
}

export class CouponRulePlugin implements IPricingRulePlugin {
  name = 'CouponRulePlugin';
  priority = 60;

  async evaluate(context: PricingContext, currentTotal: number): Promise<RuleEvaluationResult | null> {
    if (!context.couponCode) return null;

    try {
      const subserviceIds = context.items.map(i => i.subserviceId);
      const catalogData = await getCatalogBatch(subserviceIds, [], [], [context.couponCode]);
      const coupon = catalogData.coupons?.find((c: any) => c.code === context.couponCode);

      if (coupon && coupon.status === 'active' && new Date() <= new Date(coupon.expiryDate)) {
        if (currentTotal >= coupon.minOrderAmount) {
          let discount = 0;
          if (coupon.discountType === 'percentage') {
            discount = (currentTotal * coupon.discountValue) / 100;
            if (coupon.maxDiscountAmount && discount > coupon.maxDiscountAmount) {
              discount = coupon.maxDiscountAmount;
            }
          } else {
            discount = coupon.discountValue;
          }
          discount = Math.round(discount);
          return {
            ruleName: `Coupon (${coupon.code})`,
            pluginType: 'COUPON',
            chargeDelta: -discount,
            explainabilityText: `Coupon ${coupon.code}: -₹${discount}`,
            rawRuleSnapshot: coupon
          };
        }
      }
    } catch (err) {
      console.warn('[CouponRulePlugin] Failed to evaluate coupon:', err);
    }
    return null;
  }
}

export class TaxRulePlugin implements IPricingRulePlugin {
  name = 'TaxRulePlugin';
  priority = 10;

  async evaluate(context: PricingContext, currentTotal: number): Promise<RuleEvaluationResult | null> {
    // Standard GST @ 18% on taxable subtotal
    const gstRate = 0.18;
    const taxAmount = Math.round(currentTotal * gstRate);
    return {
      ruleName: 'GST (18%)',
      pluginType: 'TAX',
      chargeDelta: taxAmount,
      explainabilityText: `GST @ 18%: +₹${taxAmount}`
    };
  }
}

export class GenericPricingEngine {
  private plugins: IPricingRulePlugin[] = [
    new TimeSlotRulePlugin(),
    new MembershipRulePlugin(),
    new CouponRulePlugin(),
    new TaxRulePlugin()
  ];

  public generateHMAC(quoteData: any): string {
    const secret = process.env.JWT_SECRET;
    if (!secret) {
      throw new Error('JWT_SECRET environment variable is not configured');
    }
    const payload = JSON.stringify({
      subtotal: quoteData.subtotal,
      final_total: quoteData.final_total,
      slot_charge: quoteData.slot_charge,
      items: quoteData.items
    });
    return crypto.createHmac('sha256', secret).update(payload).digest('hex');
  }

  /**
   * Recomputes the quote HMAC from a persisted pricing_breakdown and compares
   * it to the signature stored alongside it. Used to re-establish zero-trust
   * when a client returns a quote_id at booking confirmation: the resolved
   * per-item prices and (for time_block) durations are authenticated here, so
   * a tampered amount or job length is rejected before it can be booked.
   */
  public verifyQuoteSignature(breakdown: any): boolean {
    if (!breakdown || typeof breakdown !== 'object') return false;
    const stored = breakdown.hmacSignature;
    if (typeof stored !== 'string' || !stored) return false;
    let expected: string;
    try {
      expected = this.generateHMAC({
        subtotal: breakdown.subtotal,
        final_total: breakdown.final_total,
        slot_charge: breakdown.slot_charge,
        items: breakdown.items,
      });
    } catch {
      return false;
    }
    if (expected.length !== stored.length) return false;
    try {
      return crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(stored, 'hex'));
    } catch {
      return false;
    }
  }

  public async calculateQuote(context: PricingContext) {
    const startTime = Date.now();

    // ---- Step 0: pricing-model resolution (migration 064) ----
    // fixed_package items keep the existing caller-priced path untouched.
    // time_block items are priced SERVER-SIDE from the catalog model; a
    // catalog failure degrades to the client price (warn) instead of
    // breaking quoting for everyone.
    const lines: QuoteLine[] = [];
    let resolvedItems = context.items;

    const needsCatalog = context.items.some(i => i.durationMinutes !== undefined || (i.selections && (i.selections.options || i.selections.addonIds)));
    if (needsCatalog && context.items.length > 0) {
      try {
        const catalogData = await getCatalogBatch(context.items.map(i => i.subserviceId), [], [], []);
        const byId = new Map<string, InternalSubService>();
        for (const s of catalogData.subservices || []) {
          if (s.id) byId.set(String(s.id), s);
          if (s._id) byId.set(String(s._id), s);
        }
        resolvedItems = context.items.map(item => {
          const sub = byId.get(String(item.subserviceId));
          if (!sub || sub.pricing_model_type !== 'time_block') return item;
          const r = resolveTimeBlockItem(item, sub);
          lines.push(...r.lines);
          // resolveTimeBlockItem.price is the ITEM TOTAL (quantity already
          // applied). Keep `price` as the resolved UNIT so itemsSummary's
          // `subtotal = price * quantity` stays correct instead of multiplying
          // quantity a second time.
          const qty = item.quantity > 0 ? item.quantity : 1;
          const unit = r.price / qty;
          return { ...item, price: unit, __resolvedSubtotal: r.price, __resolvedDuration: r.durationMinutes } as ContextItem & Record<string, any>;
        });
      } catch (err) {
        console.warn('[PricingEngine] Step-0 model resolution failed, falling back to client prices:', err);
        resolvedItems = context.items;
      }
    }

    const itemsSummary = resolvedItems.map(item => {
      const anyItem = item as Record<string, any>;
      const row: Record<string, any> = {
        subservice_id: item.subserviceId,
        quantity: item.quantity,
        base_price: item.price,
        subtotal: anyItem.__resolvedSubtotal ?? item.price * item.quantity,
      };
      // Signed with the quote: the server-resolved job length, so a tampered
      // duration fails verification and reaches scheduling unchanged.
      if (anyItem.__resolvedDuration != null) row.duration_minutes = anyItem.__resolvedDuration;
      return row;
    });

    const baseSubtotal = itemsSummary.reduce((acc, i) => acc + i.subtotal, 0);
    let runningTotal = baseSubtotal;

    const explainabilityTrace: any[] = [];
    const appliedRules: any[] = [];

    let slotCharge = 0;
    let membershipDiscount = 0;
    let couponDiscount = 0;
    let taxAmount = 0;

    // Run plugins ordered by priority
    const sortedPlugins = [...this.plugins].sort((a, b) => b.priority - a.priority);

    for (const plugin of sortedPlugins) {
      const before = runningTotal;
      const res = await plugin.evaluate(context, runningTotal);

      if (res && res.chargeDelta !== 0) {
        runningTotal += res.chargeDelta;
        if (runningTotal < 0) runningTotal = 0;

        explainabilityTrace.push({
          step: plugin.name,
          description: res.explainabilityText,
          before,
          change: res.chargeDelta,
          after: runningTotal,
          ruleId: res.ruleId,
          ruleName: res.ruleName,
          timestamp: new Date()
        });

        appliedRules.push(res);

        if (res.pluginType === 'TIME_SLOT') slotCharge += res.chargeDelta;
        if (res.pluginType === 'MEMBERSHIP') membershipDiscount += Math.abs(res.chargeDelta);
        if (res.pluginType === 'COUPON') couponDiscount += Math.abs(res.chargeDelta);
        if (res.pluginType === 'TAX') taxAmount += res.chargeDelta;
      }
    }

    const calculationTimeMs = Date.now() - startTime;
    const finalTotal = Math.round(runningTotal);

    const quoteData = {
      subtotal: baseSubtotal,
      slot_charge: slotCharge,
      membership_discount: membershipDiscount,
      coupon_discount: couponDiscount,
      tax_amount: taxAmount,
      final_total: finalTotal,
      items: itemsSummary,
      // Item-level explainable breakdown (owner decision: snapshot at booking
      // time). Deliberately NOT part of the HMAC payload — items[] keeps the
      // legacy signature contract intact.
      lines,
      pricingSnapshot: {
        appliedRules,
        explainabilityTrace,
        rulesVersion: 1,
        quoteCreatedAt: new Date(),
        calculationTimeMs
      }
    };

    const hmacSignature = this.generateHMAC(quoteData);

    return {
      ...quoteData,
      hmacSignature
    };
  }
}

export const pricingEngine = new GenericPricingEngine();

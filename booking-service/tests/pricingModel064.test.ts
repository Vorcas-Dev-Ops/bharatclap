/**
 * Migration 064 pricing-model tests — booking-service pricingEngine.
 * Locks the owner-approved contract from docs/catalog-pricing-redesign.md §4:
 *  - time_block items are resolved SERVER-SIDE (never trust client price)
 *  - fixed_package output stays byte-identical (client items[].price honored)
 *  - lines[] explainable breakdown, outside the HMAC payload
 *  - catalog failure degrades to client prices instead of breaking quotes
 */
import crypto from 'crypto';

jest.mock('../src/utils/internalApi', () => ({
  getActiveMembershipFeatures: jest.fn().mockResolvedValue(null),
  getCatalogBatch: jest.fn().mockResolvedValue({ subservices: [], services: [], categories: [], coupons: [] }),
}));

import { pricingEngine, resolveTimeBlockItem } from '../src/services/pricingEngine';
import { getCatalogBatch } from '../src/utils/internalApi';

const mockedGetCatalogBatch = getCatalogBatch as jest.MockedFunction<typeof getCatalogBatch>;

const timeBlockSub = {
  id: 'ss-tb',
  _id: 'ss-tb',
  subservice_name: 'Deep clean (hourly)',
  pricing_model_type: 'time_block',
  pricing_config: { rate_per_hour: 600, min_minutes: 60, max_minutes: 240 },
  option_groups: [
    { id: 'og-1', name: 'Oil type', required: true, choices: [
      { id: 'c1', label: 'Standard', price_delta: 0, extra_minutes: 0 },
      { id: 'c2', label: 'Premium', price_delta: 150, extra_minutes: 0 },
    ] },
  ],
  addons: [
    { accessory_id: 'acc-1', name: 'Disinfection', price: '199.00', extra_minutes: 15 },
  ],
};

beforeAll(() => {
  process.env.JWT_SECRET = 'test-secret-064';
});

beforeEach(() => {
  mockedGetCatalogBatch.mockReset();
  mockedGetCatalogBatch.mockResolvedValue({ subservices: [], services: [], categories: [], coupons: [] } as any);
});

describe('resolveTimeBlockItem (pure math)', () => {
  it('computes ceil(rate_per_hour * minutes / 60) and clamps to [min, max]', () => {
    const r = resolveTimeBlockItem(
      { subserviceId: 'ss-tb', quantity: 1, price: 0, durationMinutes: 90 },
      timeBlockSub as any
    );
    expect(r.price).toBe(900);
    expect(r.durationMinutes).toBe(90);
    expect(r.lines).toEqual([
      { source: 'BASE_RATE', label: '90 min @ ₹600/hr', amount: 900 },
    ]);

    const clamped = resolveTimeBlockItem(
      { subserviceId: 'ss-tb', quantity: 1, price: 0, durationMinutes: 500 },
      timeBlockSub as any
    );
    expect(clamped.durationMinutes).toBe(240);
    expect(clamped.price).toBe(2400);

    const floored = resolveTimeBlockItem(
      { subserviceId: 'ss-tb', quantity: 1, price: 0, durationMinutes: 10 },
      timeBlockSub as any
    );
    expect(floored.durationMinutes).toBe(60);
    expect(floored.price).toBe(600);
  });

  it('applies option-choice and add-on deltas as separate explainable lines', () => {
    const r = resolveTimeBlockItem(
      {
        subserviceId: 'ss-tb', quantity: 1, price: 0, durationMinutes: 120,
        selections: { options: { 'og-1': 'c2' }, addonIds: ['acc-1'] },
      },
      timeBlockSub as any
    );
    expect(r.lines.map(l => l.source)).toEqual(['BASE_RATE', 'OPTION', 'ADDON']);
    expect(r.lines[1].amount).toBe(150);
    expect(r.lines[2].amount).toBe(199); // numeric() string from catalog coerced
    expect(r.price).toBe(1200 + 150 + 199);
  });

  it('multiplies by quantity', () => {
    const r = resolveTimeBlockItem(
      {
        subserviceId: 'ss-tb', quantity: 2, price: 0, durationMinutes: 60,
        selections: { options: { 'og-1': 'c2' }, addonIds: ['acc-1'] },
      },
      timeBlockSub as any
    );
    expect(r.lines.map(l => l.amount)).toEqual([600 * 2, 150 * 2, 199 * 2]);
    expect(r.price).toBe((600 + 150 + 199) * 2);
  });
});

describe('calculateQuote step 0 — time_block resolution', () => {
  it('resolves time_block base price server-side and ignores the client price', async () => {
    mockedGetCatalogBatch.mockResolvedValue({ subservices: [timeBlockSub], services: [], categories: [], coupons: [] } as any);

    const quote = await pricingEngine.calculateQuote({
      userId: 'u1',
      items: [{ subserviceId: 'ss-tb', quantity: 1, price: 1, durationMinutes: 90 }],
    });

    // client sent price:1 — resolved must be 900 base + 18% GST = 1062
    expect(quote.subtotal).toBe(900);
    expect(quote.final_total).toBe(Math.round(900 * 1.18));
    expect(quote.lines).toEqual([
      { source: 'BASE_RATE', label: '90 min @ ₹600/hr', amount: 900 },
    ]);
  });

  it('degrades to client prices when the catalog batch call fails', async () => {
    mockedGetCatalogBatch.mockRejectedValue(new Error('catalog down'));

    const quote = await pricingEngine.calculateQuote({
      userId: 'u1',
      items: [{ subserviceId: 'ss-tb', quantity: 1, price: 500, durationMinutes: 90 }],
    });

    expect(quote.subtotal).toBe(500);
    expect(quote.lines).toEqual([]);
  });
});

describe('calculateQuote — fixed_package backwards compatibility (byte-identical gate)', () => {
  const legacyQuote = (items: any[], timeSlot?: string) => {
    // Mirrors the pre-060 engine: client prices → subtotal → GST 18%.
    const subtotal = items.reduce((a, i) => a + i.price * i.quantity, 0);
    return { subtotal, final_total: Math.round(subtotal * 1.18) };
  };

  it('does not call the catalog at all for fixed_package items', async () => {
    await pricingEngine.calculateQuote({
      userId: 'u1',
      items: [{ subserviceId: 'ss-fp', quantity: 2, price: 350 }],
    });
    expect(mockedGetCatalogBatch).not.toHaveBeenCalled();
  });

  it('produces identical totals, items[] and hmac for fixed_package quotes', async () => {
    const items = [
      { subserviceId: 'ss-fp', quantity: 2, price: 350 },
      { subserviceId: 'ss-fp2', quantity: 1, price: 999, categoryId: 'cat-1' },
    ];
    const quote = await pricingEngine.calculateQuote({ userId: 'u1', items });
    const legacy = legacyQuote(items);

    expect(quote.subtotal).toBe(legacy.subtotal);
    expect(quote.final_total).toBe(legacy.final_total);
    expect(quote.lines).toEqual([]);

    // Signature contract: payload is exactly {subtotal, final_total, slot_charge, items}
    const expectedHmac = crypto.createHmac('sha256', 'test-secret-064').update(JSON.stringify({
      subtotal: quote.subtotal,
      final_total: quote.final_total,
      slot_charge: quote.slot_charge,
      items: quote.items,
    })).digest('hex');
    expect(quote.hmacSignature).toBe(expectedHmac);
  });

  it('leaves a fixed_package item untouched even when it appears next to a time_block item', async () => {
    mockedGetCatalogBatch.mockResolvedValue({ subservices: [timeBlockSub], services: [], categories: [], coupons: [] } as any);

    const quote = await pricingEngine.calculateQuote({
      userId: 'u1',
      items: [
        { subserviceId: 'ss-fp', quantity: 1, price: 400 },
        { subserviceId: 'ss-tb', quantity: 1, price: 7, durationMinutes: 60 },
      ],
    });

    expect(quote.items[0]).toEqual({ subservice_id: 'ss-fp', quantity: 1, base_price: 400, subtotal: 400 });
    expect(quote.items[1]).toEqual({ subservice_id: 'ss-tb', quantity: 1, base_price: 600, subtotal: 600, duration_minutes: 60 });
    expect(quote.subtotal).toBe(1000);
    expect(quote.lines.length).toBe(1);
  });

  it('does NOT multiply quantity twice for a time_block item (064 double-count guard)', async () => {
    mockedGetCatalogBatch.mockResolvedValue({ subservices: [timeBlockSub], services: [], categories: [], coupons: [] } as any);

    const quote = await pricingEngine.calculateQuote({
      userId: 'u1',
      items: [{
        subserviceId: 'ss-tb', quantity: 2, price: 1, durationMinutes: 60,
        selections: { options: { 'og-1': 'c2' }, addonIds: ['acc-1'] },
      }],
    });

    // unit = 600 (base) + 150 (premium) + 199 (add-on) = 949; total = 949 x 2 = 1898
    // (the pre-fix engine produced 3796 by re-multiplying the resolved total).
    expect(quote.items[0]).toEqual({ subservice_id: 'ss-tb', quantity: 2, base_price: 949, subtotal: 1898, duration_minutes: 75 });
    expect(quote.subtotal).toBe(1898);
  });

  it('verifyQuoteSignature accepts a genuine quote and rejects tampering', async () => {
    const quote = await pricingEngine.calculateQuote({
      userId: 'u1',
      items: [{ subserviceId: 'ss-fp', quantity: 1, price: 500 }],
    });
    const breakdown = {
      subtotal: quote.subtotal, final_total: quote.final_total,
      slot_charge: quote.slot_charge, items: quote.items, hmacSignature: quote.hmacSignature,
    };
    expect(pricingEngine.verifyQuoteSignature(breakdown)).toBe(true);
    expect(pricingEngine.verifyQuoteSignature({ ...breakdown, subtotal: breakdown.subtotal + 1 })).toBe(false);
    expect(pricingEngine.verifyQuoteSignature({ ...breakdown, hmacSignature: undefined })).toBe(false);
    expect(pricingEngine.verifyQuoteSignature(null)).toBe(false);
  });
});

describe('resolveTimeBlockItem — extra_minutes scheduling (064)', () => {
  it('adds selected option/add-on extra_minutes on top of the clamped length', () => {
    const r = resolveTimeBlockItem(
      { subserviceId: 'ss-tb', quantity: 1, price: 0, durationMinutes: 60, selections: { addonIds: ['acc-1'] } },
      timeBlockSub as any
    );
    expect(r.durationMinutes).toBe(75); // 60 + 15 from the add-on; price unchanged by the extra time
    expect(r.price).toBe(600 + 199);
  });
});

/**
 * bookingQuoteConsumption.test.ts
 *
 * Locks the P0 fix: booking creation must price and schedule from the HMAC-
 * SIGNED quote's resolved items, not re-derive money from the catalog base
 * price. resolveQuoteItem is the pure decision used by both the order-total
 * and per-item loops in bookingCreationService.
 */
import { resolveQuoteItem } from '../src/services/bookingCreationService';

describe('resolveQuoteItem — quote-driven money + duration', () => {
  it('uses the quote subtotal (incl. option/add-on deltas) for a time_block line', () => {
    const quoteItems = [
      { subservice_id: 'ss-tb', quantity: 1, base_price: 949, subtotal: 1898, duration_minutes: 75 },
    ];
    const r = resolveQuoteItem(quoteItems, { subservice_id: 'ss-tb', quantity: 2 } as any, 500, 60);
    // Charged from the signed total, NOT the fallback catalog unit (500 x 2 = 1000).
    expect(r.itemTotal).toBe(1898);
    expect(r.unitPrice).toBe(949);
    expect(r.durationMinutes).toBe(75);
  });

  it('keeps fixed_package identical to catalog unit x qty when the quote carries no duration', () => {
    const quoteItems = [{ subservice_id: 'ss-fp', quantity: 3, base_price: 350, subtotal: 1050 }];
    const r = resolveQuoteItem(quoteItems, { subservice_id: 'ss-fp', quantity: 3 } as any, 350, 60);
    expect(r.itemTotal).toBe(1050);
    expect(r.durationMinutes).toBe(60); // falls back to catalog duration
  });

  it('falls back to catalog unit/duration when the quote has no matching line', () => {
    const r = resolveQuoteItem([], { subservice_id: 'ss-x', quantity: 2 } as any, 400, 90);
    expect(r.unitPrice).toBe(400);
    expect(r.itemTotal).toBe(800);
    expect(r.durationMinutes).toBe(90);
  });

  it('treats a zero resolved total as a real (free) line, not a missing one', () => {
    const quoteItems = [{ subservice_id: 'ss-free', quantity: 1, base_price: 0, subtotal: 0, duration_minutes: 30 }];
    const r = resolveQuoteItem(quoteItems, { subservice_id: 'ss-free', quantity: 1 } as any, 500, 60);
    expect(r.itemTotal).toBe(0);
    expect(r.durationMinutes).toBe(30);
  });
});

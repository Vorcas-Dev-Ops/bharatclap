import {
  PaymentStateError,
  isPaymentCaptured,
  normalizePaymentStatus,
} from '../src/repositories/paymentRepository';

describe('payment state normalization', () => {
  it.each(['Captured', 'captured', 'completed', 'paid', 'successful'])(
    'recognizes %s as captured money',
    (status) => {
      expect(normalizePaymentStatus(status)).toBe('Captured');
      expect(isPaymentCaptured(status)).toBe(true);
    }
  );

  it('keeps authorized money separate from captured money', () => {
    expect(normalizePaymentStatus('authorized')).toBe('Authorized');
    expect(isPaymentCaptured('authorized')).toBe(false);
  });

  it('does not reinterpret partial payment as a partial refund', () => {
    expect(() => normalizePaymentStatus('partially paid')).toThrow(PaymentStateError);
    expect(isPaymentCaptured('partially paid')).toBe(false);
  });

  it('fails closed for unknown gateway statuses', () => {
    expect(() => normalizePaymentStatus('mystery_status')).toThrow(PaymentStateError);
    expect(isPaymentCaptured('mystery_status')).toBe(false);
  });

  it('normalizes only explicit partial-refund states', () => {
    expect(normalizePaymentStatus('partially refunded')).toBe('Partially_Refunded');
    expect(normalizePaymentStatus('partially-refunded')).toBe('Partially_Refunded');
    expect(isPaymentCaptured('Partially_Refunded')).toBe(false);
  });
});

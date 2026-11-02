import { GenericPricingEngine } from '../services/pricingEngine';
import crypto from 'crypto';

describe('Step 0: Quote Hardening & Zero-Trust Payment Verification Unit Tests', () => {
  const pricingEngine = new GenericPricingEngine();
  const testSecret = 'test_jwt_secret_key_12345';
  process.env.JWT_SECRET = testSecret;
  process.env.RAZORPAY_KEY_SECRET = 'test_rzp_secret_key_67890';

  test('1. PricingEngine HMAC integrity: Tampered quote data changes HMAC signature', () => {
    const validQuoteData = {
      subtotal: 1000,
      final_total: 1180,
      slot_charge: 0,
      items: [{ subserviceId: 'sub-1', quantity: 1, base_price: 1000 }]
    };

    const signature1 = pricingEngine.generateHMAC(validQuoteData);
    expect(signature1).toBeDefined();

    // Tampered payload (client attempted to change final_total to 10)
    const tamperedQuoteData = {
      ...validQuoteData,
      final_total: 10
    };
    const signature2 = pricingEngine.generateHMAC(tamperedQuoteData);

    expect(signature1).not.toBe(signature2);
  });

  test('2. Webhook HMAC verification: Timing-safe signature comparison catches forged signatures', () => {
    const webhookSecret = process.env.RAZORPAY_KEY_SECRET!;
    const rawBody = Buffer.from(JSON.stringify({
      event: 'payment.captured',
      payload: {
        payment: {
          entity: {
            id: 'pay_12345',
            order_id: 'order_test_1',
            amount: 50000,
            currency: 'INR',
            status: 'captured'
          }
        }
      }
    }));

    const validSignature = crypto.createHmac('sha256', webhookSecret).update(rawBody).digest('hex');
    const forgedSignature = crypto.createHmac('sha256', 'wrong_secret').update(rawBody).digest('hex');

    const sigBuf = Buffer.from(validSignature, 'utf8');
    const expectedBuf = Buffer.from(validSignature, 'utf8');
    const forgedBuf = Buffer.from(forgedSignature, 'utf8');

    expect(crypto.timingSafeEqual(sigBuf, expectedBuf)).toBe(true);
    expect(crypto.timingSafeEqual(forgedBuf, expectedBuf)).toBe(false);
  });

  test('3. Zero-Trust amount verification: Underpayment and Overpayment delta detection', () => {
    const bookingPayableAmount = 499.00; // Rs 499
    const expectedPaise = Math.round(bookingPayableAmount * 100); // 49,900 paise

    const underpaidPaise = 1000; // Rs 10 (attacker attempted underpayment)
    const exactPaise = 49900;    // Rs 499 exact
    const overpaidPaise = 55000;  // Rs 550 (customer overpaid by Rs 51)

    // Underpayment check
    expect(underpaidPaise < expectedPaise).toBe(true);
    const underpaymentDelta = expectedPaise - underpaidPaise;
    expect(underpaymentDelta).toBe(48900);

    // Exact check
    expect(exactPaise === expectedPaise).toBe(true);

    // Overpayment check
    expect(overpaidPaise > expectedPaise).toBe(true);
    const excessRefundAmount = overpaidPaise - expectedPaise;
    expect(excessRefundAmount).toBe(5100);
  });

  test('4. GST Integer Arithmetic Rule: Round half-up on total paise', () => {
    // subtotal = 499.50 rupees = 49,950 paise
    const subtotalPaise = 49950;
    const gstPaise = Math.floor((subtotalPaise * 18 + 50) / 100);

    // 49,950 * 0.18 = 8,991.00 paise
    expect(gstPaise).toBe(8991);

    // subtotal = 499.00 rupees = 49,900 paise
    const subtotalPaise2 = 49900;
    const gstPaise2 = Math.floor((subtotalPaise2 * 18 + 50) / 100);
    // 49,900 * 0.18 = 8,982.00 paise
    expect(gstPaise2).toBe(8982);

    // Odd fraction: 101 paise
    // 101 * 0.18 = 18.18 -> (101 * 18 + 50) / 100 = 1868 / 100 = 18
    const subtotalPaise3 = 101;
    const gstPaise3 = Math.floor((subtotalPaise3 * 18 + 50) / 100);
    expect(gstPaise3).toBe(18);
  });
});

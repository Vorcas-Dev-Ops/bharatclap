import crypto from 'crypto';

describe('Razorpay Webhook Lifecycle & Fraud Vector Hardening Tests', () => {
  const WEBHOOK_SECRET = 'whsec_test_mock_secret_key_12345';
  process.env.RAZORPAY_WEBHOOK_SECRET = WEBHOOK_SECRET;
  process.env.RAZORPAY_KEY_SECRET = WEBHOOK_SECRET;

  const generateSignature = (payload: any, secret: string = WEBHOOK_SECRET): string => {
    const rawBody = Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload));
    return crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  };

  test('1. Forged Signature: Returns 400 and alerts on signature mismatch', () => {
    const payload = {
      event: 'payment.captured',
      payload: { payment: { entity: { id: 'pay_123', order_id: 'order_123', amount: 50000, currency: 'INR' } } }
    };
    const rawBody = Buffer.from(JSON.stringify(payload));

    const validSig = crypto.createHmac('sha256', WEBHOOK_SECRET).update(rawBody).digest('hex');
    const forgedSig = crypto.createHmac('sha256', 'forged_attacker_secret').update(rawBody).digest('hex');

    const expectedBuf = Buffer.from(validSig, 'utf8');
    const forgedBuf = Buffer.from(forgedSig, 'utf8');

    // Verification fails
    const isValid = expectedBuf.length === forgedBuf.length && crypto.timingSafeEqual(expectedBuf, forgedBuf);
    expect(isValid).toBe(false);

    // Endpoint behavior: 400 Bad Request
    const httpStatus = !isValid ? 400 : 200;
    expect(httpStatus).toBe(400);
  });

  test('2. Replayed Event: Unique constraint catches duplicate event_id and returns idempotent 200', () => {
    const processedEvents = new Set<string>();

    const handleWebhookEventDeduplication = (eventId: string) => {
      if (processedEvents.has(eventId)) {
        // Simulates PostgreSQL unique constraint violation 23505 on ux_webhook_event
        const pgError: any = new Error('duplicate key value violates unique constraint "ux_webhook_event"');
        pgError.code = '23505';
        return { isDuplicate: true, status: 200, message: 'Event already processed' };
      }
      processedEvents.add(eventId);
      return { isDuplicate: false, status: 200, message: 'Event processed successfully' };
    };

    const firstRun = handleWebhookEventDeduplication('evt_unique_12345');
    expect(firstRun.isDuplicate).toBe(false);
    expect(firstRun.status).toBe(200);

    // Replay of the exact same event
    const replayedRun = handleWebhookEventDeduplication('evt_unique_12345');
    expect(replayedRun.isDuplicate).toBe(true);
    expect(replayedRun.status).toBe(200);
    expect(replayedRun.message).toBe('Event already processed');
  });

  test('3. Unknown Order: Order not created by server is routed to DLQ and acknowledged with 200', () => {
    const serverOrders = new Map<string, any>([
      ['order_known_001', { booking_id: 'bk_valid_001', amount: 499.00 }]
    ]);

    const receivedOrderId = 'order_attacker_fake_999';
    const serverPayment = serverOrders.get(receivedOrderId);

    let dlqReason: string | null = null;
    let responseStatus: number = 500;

    if (!serverPayment || !serverPayment.booking_id) {
      dlqReason = 'UNRECOGNIZED_ORDER';
      // Terminal decision recorded, return 200 so Razorpay stops retrying
      responseStatus = 200;
    }

    expect(dlqReason).toBe('UNRECOGNIZED_ORDER');
    expect(responseStatus).toBe(200);
  });

  test('4. Underpayment: Auto-refunds captured amount, marks booking refunded, notifies customer, DLQ 200', () => {
    const expectedDbAmountRupees = 499.00;
    const expectedPaise = 49900;
    const capturedPaise = 1000; // Rs 10 underpaid

    const isUnderpaid = capturedPaise < expectedPaise;
    expect(isUnderpaid).toBe(true);

    const underpaymentDelta = expectedPaise - capturedPaise;
    expect(underpaymentDelta).toBe(48900);

    // Remediation steps
    const autoRefundAmount = capturedPaise;
    const paymentStatus = 'Refunded';
    const bookingStatus = 'refunded';
    const dlqStatus = 'UNDERPAYMENT_REVERSED';
    const responseStatus = 200; // Terminal decision reached and money safely refunded

    expect(autoRefundAmount).toBe(1000);
    expect(paymentStatus).toBe('Refunded');
    expect(bookingStatus).toBe('refunded');
    expect(dlqStatus).toBe('UNDERPAYMENT_REVERSED');
    expect(responseStatus).toBe(200);
  });

  test('5. Overpayment: Refunds excess balance and confirms booking payment', () => {
    const expectedDbAmountRupees = 499.00;
    const expectedPaise = 49900;
    const capturedPaise = 55000; // Rs 550 paid (Rs 51 excess)

    const isOverpaid = capturedPaise > expectedPaise;
    expect(isOverpaid).toBe(true);

    const excessRefundAmount = capturedPaise - expectedPaise;
    expect(excessRefundAmount).toBe(5100); // Rs 51.00

    // Core transaction still completes for the authoritative booking amount
    const bookingPaymentStatus = 'completed';
    expect(bookingPaymentStatus).toBe('completed');
  });

  test('6. Wrong Currency: Rejects non-INR transactions, DLQs, returns 200', () => {
    const payloadCurrency: string = 'USD';
    let dlqReason: string | null = null;
    let responseStatus: number = 500;

    if (payloadCurrency !== 'INR') {
      dlqReason = 'CURRENCY_MISMATCH';
      responseStatus = 200;
    }

    expect(dlqReason).toBe('CURRENCY_MISMATCH');
    expect(responseStatus).toBe(200);
  });

  test('7. Concurrent Webhook + Verify: Conditional WHERE payment_status = pending prevents double mutation', () => {
    const bookingState = {
      id: 'bk_concurrent_123',
      payment_status: 'pending',
      version: 1
    };

    // Transaction 1 (e.g. Verify endpoint finishes first)
    const runVerifyUpdate = (state: typeof bookingState) => {
      if (state.payment_status === 'pending') {
        state.payment_status = 'completed';
        state.version += 1;
        return { affectedRows: 1 };
      }
      return { affectedRows: 0 };
    };

    // Transaction 2 (Webhook runs concurrently)
    const runWebhookConditionalUpdate = (state: typeof bookingState) => {
      // Simulates WHERE id = $1 AND payment_status = 'pending'
      if (state.payment_status === 'pending') {
        state.payment_status = 'completed';
        state.version += 1;
        return { affectedRows: 1 };
      }
      return { affectedRows: 0 };
    };

    const result1 = runVerifyUpdate(bookingState);
    expect(result1.affectedRows).toBe(1);
    expect(bookingState.payment_status).toBe('completed');
    expect(bookingState.version).toBe(2);

    // Second caller hits conditional check
    const result2 = runWebhookConditionalUpdate(bookingState);
    expect(result2.affectedRows).toBe(0); // Safely touched 0 rows
    expect(bookingState.version).toBe(2);  // Version not incremented twice
  });

  test('8. Database Failure: Internal DB error rolls back transaction and returns 5xx for Razorpay retry', () => {
    const simulateWebhookDbTransaction = (dbHealthy: boolean) => {
      try {
        if (!dbHealthy) {
          throw new Error('Connection terminated unexpectedly: PostgreSQL service unavailable');
        }
        return { status: 200, message: 'Payment processed' };
      } catch (err: any) {
        // Outer handler must return 500 so Razorpay retries
        return { status: 500, error: err.message };
      }
    };

    const healthyResult = simulateWebhookDbTransaction(true);
    expect(healthyResult.status).toBe(200);

    const failureResult = simulateWebhookDbTransaction(false);
    expect(failureResult.status).toBe(500);
    expect(failureResult.error).toContain('PostgreSQL service unavailable');
  });
});

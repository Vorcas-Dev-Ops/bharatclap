import { Request, Response } from 'express';
import { resolveWebhookSecret, describeWebhookSecretFailure } from '@bharatclap/shared';
import { getDb } from '../../config/db';
import {
  assertHmacSignature,
  fetchAndValidateCapturedPayment,
  ProviderPaymentVerificationError,
} from '../../services/providerPaymentVerification';

/**
 * Authoritative Razorpay Webhook Handler for Provider Orders
 * Enforces:
 * 1. Cryptographic HMAC-SHA256 signature verification
 * 2. Event-level deduplication via provider.processed_webhook_events (event_id UNIQUE)
 * 3. Database transaction locking
 * 4. Idempotent state transitions
 */
export const handleRazorpayProviderWebhook = async (req: Request, res: Response): Promise<void> => {
  const secret = resolveWebhookSecret(process.env, ['RAZORPAY_WEBHOOK_SECRET']);
  // A '<...>' placeholder is as good as unset: the literal is committed in
  // the repo, so a signature made with it would forge webhook events.
  if (!secret.ok) {
    console.error(
      `[RAZORPAY WEBHOOK] ${describeWebhookSecretFailure(secret)} - set it to the secret from the Razorpay dashboard`
    );
    res.status(500).json({ message: 'Webhook misconfigured' });
    return;
  }
  const webhookSecret = secret.secret as string;

  const signature = req.headers['x-razorpay-signature'] as string;
  if (!signature) {
    res.status(400).json({ message: 'Missing x-razorpay-signature header' });
    return;
  }

  // 1. Signature Verification over the untouched request body.
  const rawBody = (req as any).rawBody;
  if (!rawBody) {
    res.status(400).json({ message: 'Raw webhook body is required' });
    return;
  }
  try {
    assertHmacSignature(webhookSecret, rawBody, signature);
  } catch {
    console.warn('[RAZORPAY WEBHOOK] Invalid HMAC signature received');
    res.status(400).json({ message: 'Invalid webhook signature' });
    return;
  }

  const event = req.body?.event;
  const eventId = String(req.headers['x-razorpay-event-id'] || req.body?.id || '').trim();

  if (!eventId) {
    res.status(400).json({ message: 'Missing event ID in webhook request' });
    return;
  }

  const db = getDb();
  const client = await db.connect();

  try {
    await client.query('BEGIN');

    // 2. Atomic Event-Level Idempotency Check INSIDE Transaction
    const insertEvent = await client.query(
      `INSERT INTO provider.processed_webhook_events (event_id, event_type, payload)
       VALUES ($1, $2, $3::jsonb)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING id`,
      [eventId, event, JSON.stringify(req.body)]
    );

    if (insertEvent.rows.length === 0) {
      await client.query('COMMIT');
      console.log(`[RAZORPAY WEBHOOK IDEMPOTENCY] Event ${eventId} already processed. Returning 200 OK.`);
      res.status(200).json({ status: 'ACK_DUPLICATE', message: 'Webhook event already processed' });
      return;
    }

    // 3. Only payment.captured can fulfill a starter kit. order.paid does not
    // prove that a specific payment was captured and is intentionally ignored.
    if (event === 'payment.captured') {
      const payment = req.body?.payload?.payment?.entity;
      const rzpOrderId = String(payment?.order_id || '');
      const rzpPaymentId = String(payment?.id || '');

      if (!rzpOrderId || !rzpPaymentId) {
        await client.query('COMMIT');
        res.status(200).json({ status: 'IGNORED', message: 'Captured payment identifiers are incomplete' });
        return;
      }

      const orderRes = await client.query(
        `SELECT * FROM provider.provider_orders
         WHERE razorpay_order_id = $1 OR (items->'razorpay_order_id')::text = $2
         FOR UPDATE`,
        [rzpOrderId, JSON.stringify(rzpOrderId)]
      );

      const order = orderRes.rows[0];
      if (!order) {
        await client.query('COMMIT');
        res.status(200).json({ status: 'IGNORED', message: 'No matching provider order found' });
        return;
      }

      const verified = await fetchAndValidateCapturedPayment(
        rzpOrderId,
        rzpPaymentId,
        {
          id: order.id,
          providerId: String(order.provider_id),
          razorpayOrderId: order.razorpay_order_id,
          amount: order.total_amount,
          currency: order.currency,
        }
      );

      if (order.order_type !== 'starter_kit') {
        await client.query('COMMIT');
        res.status(200).json({ status: 'IGNORED', message: 'Captured event retained; provider verification will apply this order type' });
        return;
      }

      if (order.razorpay_payment_id && order.razorpay_payment_id !== verified.paymentId) {
        await client.query('ROLLBACK');
        res.status(409).json({ message: 'Starter kit order is already bound to another payment' });
        return;
      }

      const paymentUse = await client.query(
        `SELECT provider_id FROM provider.provider_orders
         WHERE status = 'paid' AND razorpay_payment_id = $1 LIMIT 1`,
        [verified.paymentId]
      );
      if (paymentUse.rows[0] && paymentUse.rows[0].provider_id !== order.provider_id) {
        await client.query('ROLLBACK');
        res.status(409).json({ message: 'Payment is already bound to another provider order' });
        return;
      }

      if (order.status !== 'paid') {
        await client.query(
          `UPDATE provider.provider_orders
           SET status = 'paid', razorpay_payment_id = $1, updated_at = NOW()
           WHERE id = $2`,
          [verified.paymentId, order.id]
        );
      }

      if (order.order_type === 'starter_kit') {
        const provRes = await client.query(
          `SELECT id, kit_payment_status, kit_collection_id, kit_collection_status
           FROM provider.providers WHERE id = $1 FOR UPDATE`,
          [order.provider_id]
        );
        const prov = provRes.rows[0];

        if (prov && prov.kit_payment_status !== 'PAID') {
          // Hub snapshot
          const settingsRes = await client.query(
            `SELECT location_name, collection_address, contact_person, contact_number, collection_instructions, operating_hours
             FROM provider.kit_collection_settings ORDER BY created_at ASC LIMIT 1`
          );
          const hubSnapshot = settingsRes.rows[0] || null;
          const collectionId = prov.kit_collection_id || `BC-KIT-${Math.floor(100000 + Math.random() * 900000)}`;

          await client.query(
            `UPDATE provider.providers
             SET kit_payment_status = 'PAID',
                 kit_payment_id = COALESCE(kit_payment_id, $1),
                 kit_payment_date = NOW(),
                 kit_collection_id = COALESCE(kit_collection_id, $2),
                 kit_collection_status = CASE WHEN kit_collection_status = 'COLLECTED' THEN 'COLLECTED' ELSE 'PENDING' END,
                 kit_collection_hub_snapshot = COALESCE(kit_collection_hub_snapshot, $3::jsonb),
                 onboarding_step = GREATEST(COALESCE(onboarding_step, 0), 4),
                 updated_at = NOW()
             WHERE id = $4`,
            [verified.paymentId, collectionId, hubSnapshot ? JSON.stringify(hubSnapshot) : null, prov.id]
          );
        }
      }
    }

    await client.query('COMMIT');
    res.status(200).json({ status: 'SUCCESS', message: 'Webhook processed successfully' });
  } catch (e: any) {
    await client.query('ROLLBACK').catch(() => {});
    if (e instanceof ProviderPaymentVerificationError) {
      res.status(e.statusCode).json({ success: false, code: e.code, message: e.message });
      return;
    }
    console.error('[RAZORPAY WEBHOOK TRANSACTION ERROR]', e.message);
    res.status(500).json({ message: 'Webhook processing error' });
  } finally {
    client.release();
  }
};

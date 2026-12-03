import { Request, Response } from 'express';
import crypto from 'crypto';
import { resolveWebhookSecret, describeWebhookSecretFailure } from '@bharatclap/shared';
import { getDb } from '../config/db';
import { setPayoutDowntime } from '../services/razorpayXService';
import { processRazorpayPayoutWebhookEvent } from '../services/payoutWebhookProcessor';
import { recoverReversedSettlement } from '../services/payoutReversalRecovery';
import { postPayoutSettlementJournal } from '../utils/payoutJournal';
import { sendAdminNotification } from '../utils/internalApi';

/**
 * RazorpayX payout webhook.
 *
 * This layer owns the transport concerns only: which secret is used, whether
 * the signature is valid, which HTTP status the outcome maps to. Applying the
 * event to the settlement happens in `services/payoutWebhookProcessor.ts`,
 * where the de-duplication row and the settlement mutation share one
 * transaction - an event is never acknowledged before it was applied.
 */
export const handleRazorpayPayoutWebhook = async (req: Request, res: Response): Promise<void> => {
  try {
    const db = getDb();
    // One shared resolver for every Razorpay webhook: a missing secret and a
    // '<...>' placeholder are both a deployment mistake and both fail closed.
    // A '<...>' placeholder is as good as unset: the literal is committed in
    // the repo, so a signature made with it would forge "payout processed" and
    // mark settlements paid without any money moving.
    const secret = resolveWebhookSecret(process.env, [
      'RAZORPAY_PAYOUT_WEBHOOK_SECRET',
      'RAZORPAY_WEBHOOK_SECRET',
    ]);
    if (!secret.ok) {
      console.error(
        `[Payout Webhook] ${describeWebhookSecretFailure(secret, 'the RazorpayX dashboard')} - set it to the secret from the RazorpayX dashboard`
      );
      res.status(500).json({ message: 'Webhook processing misconfigured' });
      return;
    }
    const webhookSecret = secret.secret as string;

    const signature = req.headers['x-razorpay-signature'] as string;
    const eventIdHeader = (req.headers['x-razorpay-event-id'] as string) || req.body.event_id || req.body.id;

    if (!signature) {
      res.status(400).json({ message: 'Missing webhook signature' });
      return;
    }

    const rawBody = (req as any).rawBody || JSON.stringify(req.body);
    const expectedSignature = crypto
      .createHmac('sha256', webhookSecret)
      .update(rawBody)
      .digest('hex');

    const sigBuf = Buffer.from(signature, 'utf8');
    const expectedBuf = Buffer.from(expectedSignature, 'utf8');

    if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
      console.error('[Payout Webhook] Invalid signature');
      res.status(400).json({ message: 'Invalid webhook signature' });
      return;
    }

    if (!eventIdHeader) {
      res.status(400).json({ message: 'Missing event ID in webhook payload' });
      return;
    }

    const outcome = await processRazorpayPayoutWebhookEvent(
      {
        db,
        postJournal: postPayoutSettlementJournal,
        recoverReversal: recoverReversedSettlement,
        notifyAdmin: sendAdminNotification,
        setPayoutDowntime,
      },
      { eventId: String(eventIdHeader), payload: req.body }
    );

    if (outcome.status === 'REJECTED') {
      // The payload cannot be applied at all. Answering with a non-2xx makes
      // Razorpay retry, and because nothing was committed the retry is
      // processed again instead of being acknowledged as a duplicate.
      res.status(400).json({ message: outcome.reason });
      return;
    }

    res.status(200).json(outcome);
  } catch (error: any) {
    console.error('[RAZORPAYX WEBHOOK ERROR]', error.message);
    res.status(500).json({ message: error.message });
  }
};
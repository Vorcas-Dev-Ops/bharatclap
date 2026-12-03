import { Request, Response } from 'express';
import crypto from 'crypto';
import { resolveWebhookSecret, describeWebhookSecretFailure } from '@bharatclap/shared';
import { getDb } from '../../config/db';
import {
  applyValidationOutcome,
  extractFundAccountId,
  extractValidationEntity,
} from '../../utils/bankVerification';

export const handleFundAccountValidationWebhook = async (req: Request, res: Response): Promise<void> => {
  try {
    // A '<...>' placeholder is as good as unset: every real webhook would fail the
    // signature check and look like an attack rather than a config gap.
    const secret = resolveWebhookSecret(process.env, [
      'RAZORPAY_PAYOUT_WEBHOOK_SECRET',
      'RAZORPAY_WEBHOOK_SECRET',
    ]);
    if (!secret.ok) {
      console.error(
        `[FAV Webhook] ${describeWebhookSecretFailure(secret, 'the RazorpayX dashboard')} - set it to the secret from the RazorpayX dashboard`
      );
      res.status(500).json({ message: 'Webhook processing misconfigured' });
      return;
    }
    const webhookSecret = secret.secret as string;

    const signature = req.headers['x-razorpay-signature'] as string;
    if (!signature) {
      console.error('[FAV Webhook] Missing x-razorpay-signature header');
      res.status(400).json({ message: 'Missing signature' });
      return;
    }

    // app.ts captures the untouched body in req.rawBody — the HMAC must be
    // checked against the raw bytes, never a re-serialization of req.body.
    const rawBody = (req as any).rawBody || JSON.stringify(req.body);
    const expected = crypto.createHmac('sha256', webhookSecret).update(rawBody).digest('hex');
    const sigBuf = Buffer.from(signature, 'utf8');
    const expectedBuf = Buffer.from(expected, 'utf8');

    if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
      console.error('[FAV Webhook] Invalid signature');
      res.status(400).json({ message: 'Invalid signature' });
      return;
    }

    const { payload } = req.body;

    const validationEntity = extractValidationEntity(payload);
    const validationId = validationEntity?.id;

    if (!validationId) {
      console.error('[FAV Webhook] No validation id in payload', JSON.stringify(req.body));
      res.status(200).json({ ok: true });
      return;
    }

    const pool = getDb();

    // ── Collection VPA validations are keyed by validation id, not fund account.
    // A QR may only be issued once this has flipped the row to 'verified'.
    try {
      const vpaRes = await pool.query(
        `SELECT id, provider_id FROM provider.provider_collection_vpas
         WHERE verification_ref = $1 AND status = 'pending'
         LIMIT 1`,
        [String(validationId)]
      );
      if (vpaRes.rowCount && vpaRes.rowCount > 0) {
        const accountStatus = validationEntity?.results?.account_status;
        const isComplete = String(validationEntity?.status || '').toLowerCase() === 'completed';
        const verified = isComplete && accountStatus === 'active';
        await pool.query(
          `UPDATE provider.provider_collection_vpas
           SET status = $2,
               verification_note = $3,
               verified_at = CASE WHEN $2 = 'verified' THEN NOW() ELSE verified_at END,
               updated_at = NOW()
           WHERE id = $1`,
          [
            vpaRes.rows[0].id,
            verified ? 'verified' : 'rejected',
            verified
              ? validationEntity?.results?.registered_name || null
              : validationEntity?.results?.failure_reason || 'UPI ID could not be verified',
          ]
        );
        console.log(
          `[FAV Webhook] Collection VPA ${vpaRes.rows[0].id} → ${verified ? 'verified' : 'rejected'}`
        );
        res.status(200).json({ ok: true });
        return;
      }
    } catch (vpaErr: any) {
      console.error('[FAV Webhook] VPA resolution failed:', vpaErr?.message);
    }

    // ── Bank-account validations: the payload carries the FUND ACCOUNT id
    // (fa_...) inside payload["fund_account.validation"].entity.fund_account.id.
    // Matching on the validation id (fav_...) never resolves a provider, which
    // left every bank verification stuck on UNDER_REVIEW.
    const fundAccountId = extractFundAccountId(payload, validationEntity);

    let provRes = fundAccountId
      ? await pool.query(
          `SELECT p.id, p.user_id, b.account_holder_name, b.status AS bank_status
           FROM provider.providers p
           LEFT JOIN provider.provider_bank_details b ON b.provider_id = p.id
           WHERE p.razorpay_fund_account_id = $1
           LIMIT 1`,
          [fundAccountId]
        )
      : { rows: [], rowCount: 0 } as any;

    // Fallback: correlate via the persisted validation id (covers fund accounts
    // re-created after a bank-details change).
    if (!provRes.rowCount) {
      provRes = await pool.query(
        `SELECT p.id, p.user_id, b.account_holder_name, b.status AS bank_status
         FROM provider.providers p
         JOIN provider.provider_bank_details b ON b.provider_id = p.id
         WHERE b.razorpay_validation_id = $1
         LIMIT 1`,
        [String(validationId)]
      );
    }

    if (!provRes.rowCount) {
      console.warn('[FAV Webhook] No provider found for fund_account', fundAccountId, 'validation', validationId);
      res.status(200).json({ ok: true });
      return;
    }

    // Only terminal validations carry a verdict; intermediate events
    // (created/processing) must not flip the bank row to failed.
    const vStatus = String(validationEntity?.status || '').toLowerCase();
    if (vStatus !== 'completed' && vStatus !== 'failed') {
      console.log('[FAV Webhook] Non-terminal validation status', vStatus, 'for', validationId, '- ignoring');
      res.status(200).json({ ok: true });
      return;
    }

    await applyValidationOutcome(pool, provRes.rows[0], validationEntity);

    res.status(200).json({ ok: true });
  } catch (error: any) {
    // Unexpected failures (DB down, constraint violation, bad write) must NOT be
    // ACKed as delivered: Razorpay only retries on a non-2xx response, and the
    // 15-minute recheck job is a backstop, not a reason to swallow the error.
    console.error('[FAV Webhook] Unhandled error:', error?.message, error?.stack);
    res.status(500).json({ message: 'Webhook processing failed' });
  }
};

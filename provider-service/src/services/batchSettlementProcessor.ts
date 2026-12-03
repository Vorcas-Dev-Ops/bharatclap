import { getDb } from '../config/db';
import type { Pool } from 'pg';
import { razorpayXService, classifyFailure, buildSettlementNarration, getPayoutDowntime, normalizePayoutReference } from './razorpayXService';
import { decrypt } from '@bharatclap/shared';
import { postPayoutSettlementJournal } from '../utils/payoutJournal';
import { sendProviderNotification } from '../utils/internalApi';
import { recordValidationAttempt } from '../utils/bankVerification';
import {
  SETTLEMENT_PAYOUT_SETTLED_STATUSES,
  SETTLEMENT_PAYOUT_UNSETTLED_STATUSES,
} from './settlementPayoutGuards';

export const MAX_PAYOUT_ATTEMPTS = 3;

export interface BatchProcessingResult {
  batchId: string;
  totalSubmitted: number;
  claimedCount: number;
  skippedCount: number;
  heldCount: number;
  failedCount: number;
}

export interface PayoutOptions {
  skipCapCheck?: boolean;
}

/**
 * Apply the RazorpayX answer of a payout call to the settlement row.
 *
 * The gateway answer and the payout webhook race for the same row: the
 * webhook can already have recorded `paid` together with the real UTR while
 * the gateway call was still in flight. A settled settlement must therefore
 * never be downgraded back to `processing`, and an existing bank reference
 * must never be replaced by a weaker one.
 *
 * Exported so the race can be regression-tested against a real database
 * without calling RazorpayX.
 */
export async function applyGatewayPayoutResult(
  db: Pick<Pool, 'query'>,
  params: {
    settlementId: string;
    gatewayPayoutId: string;
    gatewayStatus: string;
    gatewayUtr?: string | null;
    idempotencyKey: string;
    now?: Date;
  }
): Promise<void> {
  const now = params.now || new Date();
  const isProcessed = params.gatewayStatus === 'processed';
  const finalStatus = isProcessed ? 'paid' : 'processing';

  // A UTR is a bank reference. When the gateway does not send one the column
  // stays empty until a later payout.updated delivers it: a fabricated value
  // would poison statement reconciliation for good.
  const utr = params.gatewayUtr ? String(params.gatewayUtr) : null;

  await db.query(
    `UPDATE provider.provider_settlements
     SET status = CASE WHEN status::text = ANY($2::text[]) THEN status ELSE $3 END,
         payout_reference_id = COALESCE(payout_reference_id, $4),
         payout_utr = COALESCE(payout_utr, $5),
         payout_idempotency_key = COALESCE(payout_idempotency_key, $6),
         payout_completed_at = COALESCE(payout_completed_at, $7),
         is_locked = FALSE,
         audit_trail = COALESCE(audit_trail, '[]'::jsonb) || $8::jsonb,
         updated_at = NOW()
     WHERE id = $1`,
    [
      params.settlementId,
      SETTLEMENT_PAYOUT_SETTLED_STATUSES,
      finalStatus,
      params.gatewayPayoutId,
      utr,
      params.idempotencyKey,
      isProcessed ? now : null,
      JSON.stringify([{
        action: isProcessed ? 'PAYOUT_COMPLETED' : 'PAYOUT_SUBMITTED',
        performed_by: 'system',
        timestamp: now.toISOString(),
        notes: isProcessed ? `Payout processed via RazorpayX (${params.gatewayPayoutId}, UTR: ${utr || 'not supplied by the gateway'})` : `Payout submitted to RazorpayX (${params.gatewayPayoutId})`
      }])
    ]
  );
}

/**
 * The request reference of the last payout attempt of a settlement.
 *
 * A timeout leaves an attempt row with status 'unknown' and the reference we
 * sent. That reference is the only handle the gateway can be asked about,
 * because the payout call never answered with a payout id.
 */
export async function readAttemptReference(
  db: Pick<Pool, 'query'>,
  settlementId: string
): Promise<string | null> {
  const res = await db.query(
    `SELECT gateway_response->>'reference_id' AS reference_id
     FROM provider.settlement_payout_attempts
     WHERE settlement_id = $1
       AND gateway_response->>'reference_id' IS NOT NULL
     ORDER BY attempt_number DESC
     LIMIT 1`,
    [settlementId]
  );
  const reference = res.rows[0]?.reference_id;
  return reference ? String(reference) : null;
}

/**
 * Process a single settlement payout with atomic state claim and permanent idempotency key.
 */
export async function processSingleSettlementPayout(
  settlementId: string,
  opts: PayoutOptions = {}
): Promise<boolean> {
  const db = getDb();
  const now = new Date();

  // 1. Atomic claim lock: transition from ready_for_payout -> processing
  const claimRes = await db.query(
    `UPDATE provider.provider_settlements
     SET status = 'processing',
         is_locked = TRUE,
         updated_at = NOW()
     WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1)
       AND (
         status = 'ready_for_payout'
         OR (status = 'failed' AND payout_attempts < $2)
       )
     RETURNING *`,
    [settlementId, MAX_PAYOUT_ATTEMPTS]
  );

  const settlement = claimRes.rows[0];
  if (!settlement) {
    return false;
  }

  // Defect K: Check if a refund arrived during/before processing
  if (settlement.refund_event_id) {
    await db.query(
      `UPDATE provider.provider_settlements
       SET status = 'refund_pending', is_locked = FALSE, updated_at = NOW()
       WHERE id = $1`,
      [settlement.id]
    );
    return false;
  }

  // 2. Auto-payout cap check
  if (!opts.skipCapCheck) {
    let maxAutoPayoutAmount = 50000;
    try {
      const cfgRes = await db.query('SELECT settings FROM provider.dispatch_settings LIMIT 1');
      const cfg = cfgRes.rows[0]?.settings || {};
      if (cfg.maxAutoPayoutAmount !== undefined) {
        maxAutoPayoutAmount = Number(cfg.maxAutoPayoutAmount);
      }
    } catch (_) {}

    if (Number(settlement.net_payable_amount) > maxAutoPayoutAmount) {
      await db.query(
        `UPDATE provider.provider_settlements
         SET status = 'held_by_admin',
             is_locked = FALSE,
             audit_trail = COALESCE(audit_trail, '[]'::jsonb) || $2::jsonb,
             updated_at = NOW()
         WHERE id = $1`,
        [
          settlement.id,
          JSON.stringify([{
            action: 'AUTO_HELD_EXCEEDS_CAP',
            performed_by: 'system',
            timestamp: now.toISOString(),
            notes: `Auto-held: payout exceeds auto-payout cap of ₹${maxAutoPayoutAmount}. Admin review required.`
          }])
        ]
      );
      return false;
    }
  }

  // 3. Provider Lookup & Bank/Fund Account Verification
  const provRes = await db.query(
    `SELECT p.*, b.account_holder_name, b.account_number_last4, b.account_number_encrypted, b.account_number_hash, b.ifsc_code, b.status AS bank_status
     FROM provider.providers p
     LEFT JOIN provider.provider_bank_details b ON b.provider_id = p.id
     WHERE p.id = $1`,
    [settlement.provider_id]
  );
  const provider = provRes.rows[0];

  if (!provider) {
    await db.query(
      `UPDATE provider.provider_settlements
       SET status = 'failed',
           is_locked = FALSE,
           updated_at = NOW()
       WHERE id = $1`,
      [settlement.id]
    );
    return false;
  }

  if (!provider.ifsc_code || !provider.account_number_encrypted) {
    await db.query(
      `UPDATE provider.provider_settlements
       SET payout_attempts = payout_attempts + 1,
           status = 'failed',
           is_locked = FALSE,
           audit_trail = COALESCE(audit_trail, '[]'::jsonb) || $2::jsonb,
           updated_at = NOW()
       WHERE id = $1`,
      [
        settlement.id,
        JSON.stringify([{
          action: 'PAYOUT_FAILED',
          performed_by: 'system',
          timestamp: now.toISOString(),
          notes: !provider.ifsc_code 
            ? 'Bank IFSC code missing' 
            : 'Encrypted bank account number missing. Provider must re-enter bank details.'
        }])
      ]
    );
    return false;
  }

  let fundAccountId = provider.razorpay_fund_account_id;
  if (!fundAccountId) {
    try {
      let contactId = provider.razorpay_contact_id;
      if (!contactId) {
        const contactRes = await razorpayXService.createContact(provider);
        contactId = contactRes.id;
        await db.query(`UPDATE provider.providers SET razorpay_contact_id = $1 WHERE id = $2`, [contactId, provider.id]);
      }

      let resolvedAccountNumber: string;
      try {
        resolvedAccountNumber = decrypt(provider.account_number_encrypted);
        if (!resolvedAccountNumber || resolvedAccountNumber.length < 6) {
          throw new Error('Decrypted account number invalid length');
        }
      } catch (decErr: any) {
        console.error(`[BATCH_SETTLEMENT] Decryption failed for provider ${provider.id}:`, decErr.message);
        await db.query(
          `UPDATE provider.provider_settlements
           SET payout_attempts = payout_attempts + 1,
               status = 'failed',
               is_locked = FALSE,
               audit_trail = COALESCE(audit_trail, '[]'::jsonb) || $2::jsonb,
               updated_at = NOW()
           WHERE id = $1`,
          [
            settlement.id,
            JSON.stringify([{
              action: 'PAYOUT_FAILED',
              performed_by: 'system',
              timestamp: now.toISOString(),
              notes: 'Failed to decrypt bank account number. Provider must re-enter bank details.'
            }])
          ]
        );
        return false;
      }

      const faRes = await razorpayXService.createFundAccount(contactId, {
        accountHolderName: provider.account_holder_name,
        accountNumber: resolvedAccountNumber,
        ifscCode: provider.ifsc_code
      });
      fundAccountId = faRes.id;
      await db.query(`UPDATE provider.providers SET razorpay_fund_account_id = $1 WHERE id = $2`, [fundAccountId, provider.id]);

      // Kick penny-drop verification for the auto-created fund account, so the
      // account reaches VERIFIED instead of silently staying unvalidated.
      try {
        await recordValidationAttempt(db, provider.id);
        const valRes = await razorpayXService.validateFundAccount(fundAccountId);
        await db.query(
          `UPDATE provider.provider_bank_details
           SET razorpay_validation_id = $1, failure_reason = NULL, updated_at = NOW()
           WHERE provider_id = $2`,
          [valRes?.id || null, provider.id]
        );
        await db.query(
          `UPDATE provider.providers SET razorpay_account_status = 'UNDER_REVIEW', updated_at = NOW() WHERE id = $1`,
          [provider.id]
        );
      } catch (valErr: any) {
        console.error(`[BATCH_SETTLEMENT] Validation trigger failed for provider ${provider.id}:`, valErr.message);
      }

      await db.query(
        `UPDATE provider.provider_settlements
         SET status = 'ready_for_payout',
             is_locked = FALSE,
             updated_at = NOW()
         WHERE id = $1`,
        [settlement.id]
      );
      return false;
    } catch (err: any) {
      await db.query(
        `UPDATE provider.provider_settlements
         SET payout_attempts = payout_attempts + 1,
             status = 'failed',
             is_locked = FALSE,
             updated_at = NOW()
         WHERE id = $1`,
        [settlement.id]
      );
      return false;
    }
  }

  // Never pay out to an account that has not passed RazorpayX verification:
  // hold the money in ready_for_payout until the webhook/recheck flips the
  // bank row to verified (FAILED or still-under-review accounts never payout).
  // Legacy rows with a verified bank stamp but no Razorpay status are allowed.
  if (
    provider.bank_status !== 'verified' ||
    provider.razorpay_account_status === 'FAILED' ||
    provider.razorpay_account_status === 'UNDER_REVIEW'
  ) {
    // The sweep re-claims ready_for_payout rows, so this branch is hit again on
    // every run for the same settlement. Only the first hold writes to the audit
    // trail and notifies the provider; payout_hold_notified_at is the stamp that
    // makes "exactly once" survive restarts and concurrent replicas.
    const firstHoldRes = await db.query(
      `UPDATE provider.provider_settlements
       SET status = 'ready_for_payout',
           audit_trail = COALESCE(audit_trail, '[]'::jsonb) || $2::jsonb,
           payout_hold_notified_at = NOW(),
           updated_at = NOW()
       WHERE id = $1
         AND payout_hold_notified_at IS NULL
       RETURNING id`,
      [
        settlement.id,
        JSON.stringify([{
          action: 'PAYOUT_HELD_BANK_UNVERIFIED',
          performed_by: 'system',
          timestamp: now.toISOString(),
          notes: `Held: bank account verification incomplete (bank_status=${provider.bank_status || 'missing'}, razorpay_status=${provider.razorpay_account_status || 'none'}).`
        }])
      ]
    );

    await db.query(
      `UPDATE provider.provider_settlements
       SET status = 'ready_for_payout',
           is_locked = FALSE,
           updated_at = NOW()
       WHERE id = $1`,
      [settlement.id]
    );

    if (firstHoldRes.rowCount && provider.user_id) {
      sendProviderNotification(
        String(provider.user_id),
        'Payout on hold - bank account not verified',
        `Your payout of ₹${Number(settlement.net_payable_amount || 0).toFixed(2)} for ${settlement.booking_display_id || 'a completed booking'} is ready but cannot be transferred until your bank account is verified. `
          + `Please open Bank Details in the app and re-enter/verify your account${provider.account_number_last4 ? ` ending ${provider.account_number_last4}` : ''}.`,
        'payment_alert',
        {
          settlement_id: settlement.id,
          booking_display_id: settlement.booking_display_id || null,
          payout_held_bank_unverified: true
        }
      ).catch(err => console.error('[BATCH_SETTLEMENT] Hold notification failed:', err?.message));
    }

    return false;
  }

  // 3a. RazorpayX tells us when a partner or beneficiary bank is down. A payout
  //     started inside a downtime window only produces failures, so the
  //     settlement goes back to the queue untouched: no COD offset, no attempt.
  const downtime = getPayoutDowntime();
  if (downtime.active) {
    await db.query(
      `UPDATE provider.provider_settlements
       SET status = 'ready_for_payout',
           is_locked = FALSE,
           audit_trail = COALESCE(audit_trail, '[]'::jsonb) || $2::jsonb,
           updated_at = NOW()
       WHERE id = $1`,
      [
        settlement.id,
        JSON.stringify([{
          action: 'PAYOUT_DEFERRED_GATEWAY_DOWNTIME',
          performed_by: 'system',
          timestamp: now.toISOString(),
          notes: `Deferred: ${downtime.reason || 'RazorpayX reported a payout downtime'}.`
        }])
      ]
    );
    console.warn(
      `[BATCH_SETTLEMENT] ${settlement.id} deferred — ${downtime.reason || 'RazorpayX payout downtime'}`
    );
    return false;
  }

  // 3b. Net outstanding COD dues against this payout (mixed COD + online providers).
  //     Effective transfer = net_payable_amount - cod_offset_amount. The offset is computed
  //     once, under a row lock, and persisted for retry idempotency (never double-decremented).
  const grossPayable = Number(settlement.net_payable_amount) || 0;
  let codOffset = Number(settlement.cod_offset_amount) || 0;

  if (codOffset === 0 && grossPayable > 0) {
    const offsetClient = await db.connect();
    try {
      await offsetClient.query('BEGIN');
      const pvRes = await offsetClient.query(
        `SELECT cod_due_balance FROM provider.providers WHERE id = $1 FOR UPDATE`,
        [settlement.provider_id]
      );
      const codBalance = Number(pvRes.rows[0]?.cod_due_balance) || 0;
      codOffset = Math.min(codBalance, grossPayable);

      if (codOffset > 0) {
        const newBal = Math.max(0, codBalance - codOffset);
        await offsetClient.query(
          `UPDATE provider.providers SET cod_due_balance = $1, updated_at = NOW() WHERE id = $2`,
          [newBal, settlement.provider_id]
        );

        // Consume oldest cod_pending dues covered by this offset.
        // The per-row breakdown is recorded: a payout that is later reversed
        // has to give the consumed dues back, and the rows that were settled
        // outright have to be put back into the consumable pool.
        let remaining = codOffset;
        const consumedRows: Array<{ id: string; due: number; consumed: number }> = [];
        const pendRes = await offsetClient.query(
          `SELECT id, cod_due_amount FROM provider.provider_settlements
           WHERE provider_id = $1 AND payment_type = 'cod' AND status = 'cod_pending' AND cod_due_amount > 0
           ORDER BY created_at ASC FOR UPDATE`,
          [settlement.provider_id]
        );
        for (const pc of pendRes.rows) {
          if (remaining <= 0) break;
          const due = Number(pc.cod_due_amount);
          if (due <= remaining) {
            remaining -= due;
            consumedRows.push({ id: String(pc.id), due, consumed: due });
            await offsetClient.query(
              `UPDATE provider.provider_settlements SET status = 'cod_settled', cod_due_amount = 0, updated_at = NOW() WHERE id = $1`,
              [pc.id]
            );
          } else {
            consumedRows.push({ id: String(pc.id), due, consumed: remaining });
            await offsetClient.query(
              `UPDATE provider.provider_settlements SET cod_due_amount = cod_due_amount - $1, updated_at = NOW() WHERE id = $2`,
              [remaining, pc.id]
            );
            remaining = 0;
          }
        }

        await offsetClient.query(
          `UPDATE provider.provider_settlements
           SET cod_offset_amount = $1,
               audit_trail = COALESCE(audit_trail, '[]'::jsonb) || $2::jsonb,
               updated_at = NOW()
           WHERE id = $3`,
          [codOffset, JSON.stringify([{
            action: 'COD_DUES_NETTED_FROM_PAYOUT',
            performed_by: 'system',
            timestamp: now.toISOString(),
            notes: `₹${codOffset.toFixed(2)} of outstanding COD dues netted against this payout. Effective transfer: ₹${(grossPayable - codOffset).toFixed(2)}.`,
            meta: { consumed: consumedRows },
          }]), settlement.id]
        );
      }
      await offsetClient.query('COMMIT');
    } catch (offErr: any) {
      await offsetClient.query('ROLLBACK');
      console.error(`[BATCH_SETTLEMENT] COD offset failed for settlement ${settlement.id}:`, offErr.message);
      codOffset = 0; // non-fatal: pay full amount, admin reviews via audit
    } finally {
      offsetClient.release();
    }
  }

  const payoutAmount = Math.max(0, grossPayable - codOffset);

  // 3c. COD dues fully consumed the payable → settle as ₹0 transfer, no gateway call.
  if (payoutAmount <= 0) {
    await db.query(
      `UPDATE provider.provider_settlements
       SET status = 'paid',
           payout_reference_id = COALESCE(payout_reference_id, $2),
           payout_utr = COALESCE(payout_utr, $3),
           payout_completed_at = NOW(),
           is_locked = FALSE,
           audit_trail = COALESCE(audit_trail, '[]'::jsonb) || $4::jsonb,
           updated_at = NOW()
       WHERE id = $1`,
      [settlement.id, `cod_offset_${settlement.id}`, 'COD_OFFSET_FULL',
       JSON.stringify([{ action: 'PAYOUT_SETTLED_VIA_COD_OFFSET', performed_by: 'system', timestamp: now.toISOString(),
         notes: `Entire net payable of ₹${grossPayable.toFixed(2)} applied against outstanding COD dues. No cash transfer required.` }])]
    );

    // No bank transfer happened: the whole payable cleared against COD dues.
    await postPayoutSettlementJournal({
      settlementId: String(settlement.id),
      providerId: settlement.provider_id,
      transferAmount: 0,
      codOffsetAmount: grossPayable,
      reason: 'settled-by-cod-offset',
    });

    return true;
  }

  // 4. Permanent idempotency key — assigned once, reused across all retries
  const currentAttemptNum = (Number(settlement.payout_attempts) || 0) + 1;
  const idempotencyKey = settlement.payout_idempotency_key || `bharatclap:settlement:${settlement.id}`;

  // The reference we send with the payout. It is persisted with the attempt,
  // because it is the only handle the gateway can be asked about when the
  // payout call times out and never returns a payout id.
  const payoutReference = normalizePayoutReference(
    String(settlement.booking_display_id || settlement.id)
  );

  // Persist the permanent key if not already set
  if (!settlement.payout_idempotency_key) {
    await db.query(
      `UPDATE provider.provider_settlements SET payout_idempotency_key = $1 WHERE id = $2`,
      [idempotencyKey, settlement.id]
    );
  }

  // 4b. Reconcile with the gateway BEFORE retrying.
  //
  // The gateway reference is the payout id we got back. When we never got
  // one (the payout call timed out), the request reference we sent is the
  // only handle we have - RazorpayX stores it against the payout, so it can
  // be looked up.
  //
  // When the gateway cannot tell us what happened, the payout is NOT retried:
  // the money may have moved, and a blind retry would pay the partner twice.
  const priorReference = settlement.payout_reference_id || null;
  const attemptReference = priorReference ? null : await readAttemptReference(db, settlement.id);

  if (priorReference || attemptReference) {
    let priorStatus: any = null;
    try {
      priorStatus = priorReference
        ? await razorpayXService.getPayoutStatus(priorReference)
        : await razorpayXService.findPayoutByReference(attemptReference as string);
    } catch (err: any) {
      console.error(
        `[BATCH_SETTLEMENT] Could not reconcile settlement ${settlement.id} with the gateway: ${err?.message}`
      );
    }

    if (priorStatus?.status === 'processed') {
      // Gateway already processed — just update our record. The status write
      // is guarded: if the payout webhook already settled this settlement,
      // this reconciliation must not change anything.
      await db.query(
        `UPDATE provider.provider_settlements
         SET status = CASE WHEN status::text = ANY($2::text[]) THEN status ELSE 'paid' END,
             payout_reference_id = COALESCE(payout_reference_id, $3),
             payout_utr = COALESCE(payout_utr, $4),
             payout_completed_at = COALESCE(payout_completed_at, $5),
             is_locked = FALSE,
             audit_trail = COALESCE(audit_trail, '[]'::jsonb) || $6::jsonb,
             updated_at = NOW()
         WHERE id = $1`,
        [settlement.id, SETTLEMENT_PAYOUT_SETTLED_STATUSES,
         priorStatus.id ? String(priorStatus.id) : null,
         priorStatus.utr ? String(priorStatus.utr) : null, now,
         JSON.stringify([{ action: 'RECONCILED_BEFORE_RETRY', performed_by: 'system', timestamp: now.toISOString(),
           notes: `Gateway confirms prior payout succeeded (ref: ${priorReference || attemptReference})` }])]
      );

      await postPayoutSettlementJournal({
        settlementId: String(settlement.id),
        providerId: settlement.provider_id,
        transferAmount: payoutAmount,
        codOffsetAmount: codOffset,
        reason: 'reconciled-before-retry',
      });

      return true;
    }

    const gatewayStatus = priorStatus ? String(priorStatus.status) : null;

    if (gatewayStatus && ['failed', 'reversed', 'rejected'].includes(gatewayStatus)) {
      // The gateway knows the transfer failed: retrying with the same
      // idempotency key is safe.
      console.log(
        `[BATCH_SETTLEMENT] ${settlement.id} gateway reports '${gatewayStatus}' - retrying with the same idempotency key`
      );
    } else if (gatewayStatus && ['queued', 'pending', 'processing'].includes(gatewayStatus)) {
      // The transfer is still in flight at the gateway. It must not be sent
      // again - the settlement waits for the webhook or the reconciliation.
      await db.query(
        `UPDATE provider.provider_settlements
         SET status = 'processing',
             payout_reference_id = COALESCE(payout_reference_id, $2),
             is_locked = FALSE,
             audit_trail = COALESCE(audit_trail, '[]'::jsonb) || $3::jsonb,
             updated_at = NOW()
         WHERE id = $1`,
        [settlement.id, String(priorStatus.id), JSON.stringify([{
           action: 'PAYOUT_STILL_IN_FLIGHT',
           performed_by: 'system',
           timestamp: now.toISOString(),
           notes: `The gateway reports the payout as '${gatewayStatus}' - the transfer is not sent again.`,
         }])]
      );
      return false;
    } else {
      // The outcome is unknown: the gateway could not confirm the transfer
      // (or could not be reached at all). An automatic retry could pay the
      // partner twice, so an admin decides what happens next.
      await db.query(
        `UPDATE provider.provider_settlements
         SET status = 'held_by_admin',
             is_locked = FALSE,
             audit_trail = COALESCE(audit_trail, '[]'::jsonb) || $2::jsonb,
             updated_at = NOW()
         WHERE id = $1`,
        [settlement.id, JSON.stringify([{
           action: 'PAYOUT_OUTCOME_UNKNOWN_HELD',
           performed_by: 'system',
           timestamp: now.toISOString(),
           notes: `The gateway could not confirm the payout (reference: ${priorReference || attemptReference || 'not recorded'}). The payout was not retried, because the money may have moved.`,
         }])]
      );
      return false;
    }
  }

  await db.query(
    `INSERT INTO provider.settlement_payout_attempts (
       settlement_id, attempt_number, status, gateway_response
     ) VALUES ($1, $2, 'processing', $3::jsonb)`,
    [
      settlement.id,
      currentAttemptNum,
      JSON.stringify({
        idempotency_key: idempotencyKey,
        reference_id: payoutReference,
        amount: payoutAmount,
        cod_offset_amount: codOffset,
      }),
    ]
  );

  // 5. Trigger RazorpayX Payout Call
  try {
    // The narration is sanitised by the service (RazorpayX accepts only
    // a-z, A-Z, 0-9 and space) and the booking reference comes first, because
    // banks truncate the narration to its first few characters.
    const payoutRes = await razorpayXService.createPayout(
      fundAccountId,
      payoutAmount,
      idempotencyKey,
      buildSettlementNarration(payoutReference),
      payoutReference
    );

    const isProcessed = payoutRes.status === 'processed';
    const finalStatus = isProcessed ? 'paid' : 'processing';

    await applyGatewayPayoutResult(db, {
      settlementId: settlement.id,
      gatewayPayoutId: payoutRes.id,
      gatewayStatus: payoutRes.status,
      gatewayUtr: payoutRes.utr,
      idempotencyKey,
      now,
    });

    await db.query(
      `UPDATE provider.settlement_payout_attempts
       SET status = $2,
           gateway_response = $3::jsonb
       WHERE settlement_id = $1 AND attempt_number = $4`,
      [settlement.id, payoutRes.status || finalStatus, JSON.stringify(payoutRes), currentAttemptNum]
    );

    if (isProcessed) {
      await postPayoutSettlementJournal({
        settlementId: String(settlement.id),
        providerId: settlement.provider_id,
        transferAmount: payoutAmount,
        codOffsetAmount: codOffset,
        reason: 'payout-processed',
      });
    }

    return true;
  } catch (err: any) {
    const errData = err.response?.data?.error || {};
    const statusCode = err.response?.status;
    const isTimeout = !err.response && (err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT' || err.message?.includes('timeout'));
    // err.code carries our own error kinds (CONFIG_ERROR = a missing setting),
    // so it must survive when the gateway did not answer at all.
    const classification = classifyFailure(
      errData.code || err.code,
      errData.description || err.message,
      statusCode
    );

    // ponytail: Timeout does NOT mean failed — it means UNKNOWN.
    // Keep in 'processing' so reconciliation cron picks it up.
    let nextStatus: string;
    if (isTimeout) {
      nextStatus = 'processing';
    } else if (!classification.isRetryable) {
      nextStatus = 'held_by_admin';
    } else {
      nextStatus = currentAttemptNum >= MAX_PAYOUT_ATTEMPTS ? 'failed' : 'ready_for_payout';
    }

    // The gateway call failed, but the payout webhook may have settled this
    // settlement in the meantime (the money did move). The status write is
    // guarded so a failure never downgrades a settled settlement back into
    // the payout queue — that would pay the partner twice.
    await db.query(
      `UPDATE provider.provider_settlements
       SET payout_attempts = $2,
           status = CASE WHEN status::text = ANY($6::text[]) THEN status ELSE $3 END,
           is_locked = $4,
           audit_trail = COALESCE(audit_trail, '[]'::jsonb) || $5::jsonb,
           updated_at = NOW()
       WHERE id = $1`,
      [
        settlement.id,
        currentAttemptNum,
        nextStatus,
        isTimeout, // Keep lock if timeout — reconciliation will resolve
        JSON.stringify([{
          action: isTimeout ? 'PAYOUT_TIMEOUT_UNKNOWN' : 'PAYOUT_FAILED',
          performed_by: 'system',
          timestamp: now.toISOString(),
          notes: isTimeout ? `Gateway timeout — outcome unknown. Reconciliation required.` : classification.failureReason
        }]),
        SETTLEMENT_PAYOUT_SETTLED_STATUSES
      ]
    );

    // The attempt row keeps the request reference and the idempotency key:
    // a timeout means UNKNOWN, and the reconciliation needs the reference to
    // ask the gateway about this exact transfer. The existing payload is
    // merged, not overwritten, so the idempotency key survives the failure.
    await db.query(
      `UPDATE provider.settlement_payout_attempts
       SET status = $2,
           error_message = $3,
           gateway_response = COALESCE(gateway_response, '{}'::jsonb) || $4::jsonb
       WHERE settlement_id = $1 AND attempt_number = $5`,
      [
        settlement.id,
        isTimeout ? 'unknown' : 'failed',
        isTimeout ? 'Gateway timeout' : classification.failureReason,
        JSON.stringify({
          ...(err.response?.data ? { error: err.response.data } : {}),
          message: err.message,
          outcome: isTimeout ? 'unknown' : 'failed',
          reference_id: payoutReference,
          idempotency_key: idempotencyKey,
          amount: payoutAmount,
          cod_offset_amount: codOffset,
          ...(isTimeout ? { timeout_at: new Date().toISOString() } : {}),
        }),
        currentAttemptNum,
      ]
    );

    return false;
  }
}

/**
 * Asynchronously process a batch of settlements with chunking and concurrency control.
 */
export async function batchProcessSettlements(settlementIds: string[]): Promise<BatchProcessingResult> {
  const db = getDb();
  const batchRef = `batch_${Date.now()}`;
  const batchStartedAt = new Date();

  // Every payout belongs to exactly one batch run, so operations can reconcile
  // "what did we pay today, how much was COD offset, what failed".
  let batchId: string | null = null;
  try {
    const batchRes = await db.query(
      `INSERT INTO provider.settlement_batches
         (batch_ref, period_start, total_settlements, status, created_by)
       VALUES ($1, $2, $3, 'running', $4)
       RETURNING id`,
      [batchRef, batchStartedAt, settlementIds.length, 'system']
    );
    batchId = batchRes.rows[0].id;

    await db.query(
      `UPDATE provider.provider_settlements
       SET batch_id = $1, updated_at = NOW()
       WHERE id::text = ANY($2) AND batch_id IS NULL`,
      [batchId, settlementIds]
    );
  } catch (batchErr: any) {
    // Never block real money movement because the reporting row failed.
    console.error(`[BATCH_SETTLEMENT] Could not open settlement batch ${batchRef}:`, batchErr.message);
    batchId = null;
  }

  let claimedCount = 0;
  let skippedCount = 0;

  const CHUNK_SIZE = 25;
  for (let i = 0; i < settlementIds.length; i += CHUNK_SIZE) {
    const chunk = settlementIds.slice(i, i + CHUNK_SIZE);
    const results = await Promise.all(
      chunk.map(async id => {
        try {
          return await processSingleSettlementPayout(id);
        } catch {
          return false;
        }
      })
    );

    for (const res of results) {
      if (res) claimedCount++;
      else skippedCount++;
    }
  }

  const countRes = await db.query(
    `SELECT status, COUNT(*)::int as count
     FROM provider.provider_settlements
     WHERE id::text = ANY($1) AND status IN ('held_by_admin', 'failed')
     GROUP BY status`,
    [settlementIds]
  );

  const statusMap: Record<string, number> = {};
  for (const row of countRes.rows) {
    statusMap[row.status] = Number(row.count);
  }

  const failedCount = statusMap['failed'] || 0;
  const heldCount = statusMap['held_by_admin'] || 0;

  if (batchId) {
    try {
      const totalsRes = await db.query(
        `SELECT COUNT(DISTINCT provider_id)::int AS partners,
                COUNT(*)::int AS settlements,
                COALESCE(SUM(net_payable_amount), 0) AS payable,
                COALESCE(SUM(cod_offset_amount), 0) AS cod_offset,
                COALESCE(SUM(cod_due_amount), 0) AS deductions,
                COUNT(*) FILTER (WHERE status = 'paid')::int AS successful,
                COUNT(*) FILTER (WHERE status IN ('failed', 'held_by_admin'))::int AS failed
         FROM provider.provider_settlements
         WHERE batch_id = $1`,
        [batchId]
      );
      const t = totalsRes.rows[0] || {};
      const finalStatus = Number(t.failed) === 0
        ? 'completed'
        : Number(t.successful) > 0 ? 'partial' : 'failed';

      await db.query(
        `UPDATE provider.settlement_batches
         SET total_partners = $2,
             total_settlements = $3,
             total_payable = $4,
             total_cod_offset = $5,
             total_deductions = $6,
             successful_payouts = $7,
             failed_payouts = $8,
             status = $9,
             completed_at = NOW()
         WHERE id = $1`,
        [batchId, t.partners || 0, t.settlements || 0, t.payable || 0, t.cod_offset || 0,
         t.deductions || 0, t.successful || 0, t.failed || 0, finalStatus]
      );
    } catch (finaliseErr: any) {
      console.error(`[BATCH_SETTLEMENT] Could not finalise batch ${batchRef}:`, finaliseErr.message);
    }
  }

  return {
    batchId: batchRef,
    totalSubmitted: settlementIds.length,
    claimedCount,
    skippedCount,
    heldCount,
    failedCount,
  };
}

/**
 * Reconciliation Engine: Queries RazorpayX directly for settlements in 'processing' status.
 */
export async function reconcileStuckPayouts(): Promise<{ totalStuck: number; reconciledCount: number; orphanReleased: number }> {
  const db = getDb();
  let reconciledCount = 0;

  // ── Pass 1a: a payout whose outcome is UNKNOWN ─────────────────────────
  // A timeout leaves an attempt row with status 'unknown': the request may
  // have reached the gateway and the money may have moved. Such a row is
  // NEVER released back into the payout queue - that would pay the partner
  // twice. It is resolved against the gateway first, using the request
  // reference that was persisted with the attempt, and only handed to an
  // admin when the gateway cannot tell us what happened.
  const unknownRes = await db.query(
    `SELECT s.id, s.provider_id, s.net_payable_amount, s.cod_offset_amount,
            s.payout_utr, s.booking_display_id,
            a.gateway_response->>'reference_id' AS request_reference
     FROM provider.provider_settlements s
     JOIN LATERAL (
       SELECT gateway_response
       FROM provider.settlement_payout_attempts
       WHERE settlement_id = s.id AND status = 'unknown'
       ORDER BY attempt_number DESC
       LIMIT 1
     ) a ON TRUE
     WHERE s.status = 'processing'
       AND (s.payout_reference_id IS NULL OR s.payout_reference_id = '')
       AND s.updated_at <= NOW() - INTERVAL '5 minutes'`
  );

  for (const s of unknownRes.rows) {
    const reference = s.request_reference ? String(s.request_reference) : null;
    let payout: any = null;
    if (reference) {
      try {
        payout = await razorpayXService.findPayoutByReference(reference);
      } catch (err: any) {
        console.error(`[RECONCILIATION-ERROR] Settlement ${s.id}:`, err.message);
      }
    }

    if (!payout) {
      // The gateway cannot confirm this transfer. It is NOT released back into
      // the payout queue: the money may have moved and a retry would pay the
      // partner twice. An admin decides what happens next.
      await db.query(
        `UPDATE provider.provider_settlements
         SET is_locked = FALSE,
             status = 'held_by_admin',
             audit_trail = COALESCE(audit_trail, '[]'::jsonb) || $2::jsonb,
             updated_at = NOW()
         WHERE id = $1`,
        [s.id, JSON.stringify([{
           action: 'PAYOUT_OUTCOME_UNKNOWN_HELD',
           performed_by: 'system',
           timestamp: new Date().toISOString(),
           notes: `The outcome of this payout is unknown (request reference: ${reference || 'not recorded'}) and the gateway could not confirm it. The payout was not retried, because the money may have moved.`,
         }])]
      );
      continue;
    }

    if (payout.status === 'processed') {
      // A UTR is a bank reference. When neither the gateway nor our record has
      // one, the column stays empty until a later payout.updated delivers it.
      const utr = payout.utr
        ? String(payout.utr)
        : (s.payout_utr ? String(s.payout_utr) : null);
      await db.query(
        `UPDATE provider.provider_settlements
         SET status = CASE WHEN status::text = ANY($2::text[]) THEN status ELSE 'paid' END,
             payout_reference_id = COALESCE(payout_reference_id, $3),
             payout_utr = COALESCE(payout_utr, $4),
             payout_completed_at = COALESCE(payout_completed_at, $5),
             is_locked = FALSE,
             audit_trail = COALESCE(audit_trail, '[]'::jsonb) || $6::jsonb,
             updated_at = NOW()
         WHERE id = $1`,
        [
          s.id,
          SETTLEMENT_PAYOUT_SETTLED_STATUSES,
          String(payout.id),
          utr,
          new Date(),
          JSON.stringify([{
            action: 'RECONCILED_UNKNOWN_VIA_CRON',
            performed_by: 'system',
            timestamp: new Date().toISOString(),
            notes: `A payout whose outcome was unknown turned out to be processed (ref: ${reference}). UTR: ${utr || 'not supplied by the gateway'}`
          }])
        ]
      );

      await postPayoutSettlementJournal({
        settlementId: String(s.id),
        providerId: s.provider_id,
        transferAmount: Math.max(0, Number(s.net_payable_amount || 0) - Number(s.cod_offset_amount || 0)),
        codOffsetAmount: Number(s.cod_offset_amount || 0),
        reason: 'reconciled-unknown-via-cron',
      });

      reconciledCount++;
      continue;
    }

    if (['failed', 'reversed', 'rejected'].includes(String(payout.status))) {
      const classification = classifyFailure(
        payout.failure_reason,
        'RazorpayX reconciliation reports payout failure'
      );
      const nextStatus = classification.isRetryable ? 'failed' : 'held_by_admin';

      await db.query(
        `UPDATE provider.provider_settlements
         SET status = $2,
             is_locked = FALSE,
             payout_reference_id = COALESCE(payout_reference_id, $3),
             audit_trail = COALESCE(audit_trail, '[]'::jsonb) || $4::jsonb,
             updated_at = NOW()
         WHERE id = $1 AND status::text <> ALL($5::text[])`,
        [
          s.id,
          nextStatus,
          String(payout.id),
          JSON.stringify([{
            action: 'RECONCILED_FAILED_VIA_CRON',
            performed_by: 'system',
            timestamp: new Date().toISOString(),
            notes: `Reconciliation confirmed payout failure: ${classification.failureReason}`
          }]),
          SETTLEMENT_PAYOUT_UNSETTLED_STATUSES
        ]
      );
      reconciledCount++;
      continue;
    }

    // Still in flight at the gateway (queued / pending / processing): the
    // settlement waits for the webhook or for the next reconciliation run.
    await db.query(
      `UPDATE provider.provider_settlements
       SET payout_reference_id = COALESCE(payout_reference_id, $2),
           is_locked = FALSE,
           updated_at = NOW()
       WHERE id = $1`,
      [s.id, String(payout.id)]
    );
  }

  // ── Pass 1b: Recover crash-orphaned locks ─────────────────────────────
  // A lock without a payout id and without an unknown attempt is a process
  // that died before it could talk to the gateway: no money moved, so the
  // settlement can go back into the payout queue.
  const orphanRes = await db.query(
    `UPDATE provider.provider_settlements s
     SET is_locked = FALSE,
         status = 'ready_for_payout',
         audit_trail = COALESCE(s.audit_trail, '[]'::jsonb) || $1::jsonb,
         updated_at = NOW()
     WHERE s.is_locked = TRUE
       AND (s.payout_reference_id IS NULL OR s.payout_reference_id = '')
       AND s.updated_at <= NOW() - INTERVAL '5 minutes'
       AND NOT EXISTS (
         SELECT 1 FROM provider.settlement_payout_attempts a
         WHERE a.settlement_id = s.id AND a.status = 'unknown'
       )`,
    [JSON.stringify([{
      action: 'LOCK_RELEASED_ORPHAN_RECOVERY',
      performed_by: 'system',
      timestamp: new Date().toISOString(),
      notes: 'Lock held >5min with no payout ID and no unknown attempt. Reset to ready_for_payout.'
    }])]
  );
  const orphanReleased = orphanRes.rowCount || 0;

  // Pass 2: Reconcile settlements in processing status
  const stuckRes = await db.query(
    `SELECT id, payout_reference_id, payout_utr, provider_id, net_payable_amount, cod_offset_amount
     FROM provider.provider_settlements
     WHERE status = 'processing'
       AND payout_reference_id IS NOT NULL
       AND updated_at <= NOW() - INTERVAL '5 minutes'`
  );

  for (const s of stuckRes.rows) {
    try {
      const payoutStatus = await razorpayXService.getPayoutStatus(s.payout_reference_id);
      const now = new Date();

      if (payoutStatus.status === 'processed') {
        // A UTR is a bank reference. When neither the gateway nor our record
        // has one, the column stays empty until a later payout.updated
        // delivers it - a fabricated value would poison statement
        // reconciliation for good.
        const utr = payoutStatus.utr
          ? String(payoutStatus.utr)
          : (s.payout_utr ? String(s.payout_utr) : null);
        await db.query(
          `UPDATE provider.provider_settlements
           SET status = CASE WHEN status::text = ANY($2::text[]) THEN status ELSE 'paid' END,
               payout_utr = COALESCE(payout_utr, $3),
               payout_completed_at = COALESCE(payout_completed_at, $4),
               audit_trail = COALESCE(audit_trail, '[]'::jsonb) || $5::jsonb,
               updated_at = NOW()
           WHERE id = $1`,
          [
            s.id,
            SETTLEMENT_PAYOUT_SETTLED_STATUSES,
            utr,
            now,
            JSON.stringify([{
              action: 'RECONCILED_VIA_CRON',
              performed_by: 'system',
              timestamp: now.toISOString(),
              notes: `Payout status reconciled directly with RazorpayX. UTR: ${utr || 'not supplied by the gateway'}`
            }])
          ]
        );

        await postPayoutSettlementJournal({
          settlementId: String(s.id),
          providerId: s.provider_id,
          transferAmount: Math.max(0, Number(s.net_payable_amount || 0) - Number(s.cod_offset_amount || 0)),
          codOffsetAmount: Number(s.cod_offset_amount || 0),
          reason: 'reconciled-via-cron',
        });

        reconciledCount++;
      } else if ((payoutStatus.status as string) === 'failed' || payoutStatus.status === 'reversed' || payoutStatus.status === 'rejected') {
        const classification = classifyFailure(payoutStatus.failure_reason, 'RazorpayX reconciliation reports payout failure');
        const nextStatus = classification.isRetryable ? 'failed' : 'held_by_admin';

        await db.query(
          `UPDATE provider.provider_settlements
           SET status = $2,
               audit_trail = COALESCE(audit_trail, '[]'::jsonb) || $3::jsonb,
               updated_at = NOW()
           WHERE id = $1 AND status::text <> ALL($4::text[])`,
          [
            s.id,
            nextStatus,
            JSON.stringify([{
              action: 'RECONCILED_FAILED_VIA_CRON',
              performed_by: 'system',
              timestamp: now.toISOString(),
              notes: `Reconciliation confirmed payout failure: ${classification.failureReason}`
            }]),
            SETTLEMENT_PAYOUT_UNSETTLED_STATUSES
          ]
        );
        reconciledCount++;
      }
    } catch (err: any) {
      console.error(`[RECONCILIATION-ERROR] Settlement ${s.id}:`, err.message);
    }
  }

  return { totalStuck: stuckRes.rowCount || 0, reconciledCount, orphanReleased };
}

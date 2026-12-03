import type { Pool } from 'pg';
import { classifyFailure } from './razorpayXService';
import {
  SETTLEMENT_PAYOUT_FINAL_STATUSES,
  SETTLEMENT_PAYOUT_UNSETTLED_STATUSES,
} from './settlementPayoutGuards';

/**
 * RazorpayX payout webhook processing.
 *
 * Two properties this module owns:
 *
 *  1. **An event is never acknowledged before it has been applied.**
 *     The de-duplication row and the settlement mutation share a single
 *     transaction. If anything fails, both roll back together, so Razorpay's
 *     retry finds no committed row and the event is processed again. Before
 *     this, the row was committed before the work started and the `processed`
 *     flag was never used to gate anything: one transient failure turned the
 *     retry into a `200 ACK_DUPLICATE` and the settlement was never settled.
 *
 *  2. **A late or weaker event never overwrites a settled settlement.**
 *     Every status write is guarded by the shared status vocabulary, and the
 *     first real UTR wins: a fabricated value is never stored and an existing
 *     bank reference is never replaced.
 *
 * The HTTP layer (signature check, response codes) stays in
 * `controllers/payoutWebhookController.ts`; everything here is a plain
 * function over injected dependencies so it can be tested without a gateway.
 */

export interface PayoutWebhookJournalParams {
  settlementId: string;
  providerId?: string | null;
  /** Money that actually left the platform bank account. */
  transferAmount: number;
  /** Partner-collected dues netted against the payout (no cash moved). */
  codOffsetAmount: number;
  reason: string;
}

export interface PayoutWebhookDependencies {
  /** Only `connect` is needed: every statement runs on one transaction client. */
  db: Pick<Pool, 'connect'>;
  /**
   * Posts the accounting entry for a settled payout. It is idempotent on the
   * settlement id, so the batch processor, the reconciliation cron and this
   * webhook can all reach it and only one entry will exist.
   */
  postJournal: (params: PayoutWebhookJournalParams) => Promise<void>;
  /**
   * Unwinds a payout that was marked paid and is then reversed by the bank:
   * the journal reversal, the COD offset that has to be given back and the
   * wallet clawback. It runs after the commit, because it acts on the
   * settled state.
   */
  recoverReversal?: (params: {
    settlementId: string;
    providerId?: string | null;
    /** Cash that left the platform account and was returned by the bank. */
    transferAmount: number;
    /** Partner-collected dues that were netted against the payout. */
    codOffsetAmount: number;
    reason: string;
  }) => Promise<unknown>;
  /** Admin alert. External call, so it runs after the commit. */
  notifyAdmin?: (
    title: string,
    message: string,
    type: string,
    metadata?: Record<string, unknown>
  ) => Promise<void> | void;
  /** Payout downtime switch. In-process state, so it runs after the commit. */
  setPayoutDowntime?: (active: boolean, detail: string | null) => void;
}

export type PayoutWebhookOutcome =
  /** The event id was already applied. Nothing was changed. */
  | { status: 'ACK_DUPLICATE' }
  /** A rails-downtime notice. No payout was touched. */
  | { status: 'ACK_DOWNTIME'; downtime_active: boolean }
  /** No settlement matches this payout id. */
  | { status: 'ACK_UNMATCHED' }
  /** The settlement was already settled by an earlier delivery. */
  | { status: 'ACK_ALREADY_PAID'; settlement_status: string }
  /** The event was applied (or deliberately ignored because it was stale). */
  | { status: 'ACK_SUCCESS'; settlement_status: string; event: string; utr?: string | null }
  /** The payload cannot be processed at all. */
  | { status: 'REJECTED'; reason: string };

/**
 * Apply one RazorpayX payout event to the settlement it belongs to.
 *
 * @throws whatever the database raises, so the HTTP layer can answer with a
 *         non-2xx and let Razorpay retry. The transaction is rolled back
 *         before the error leaves this function.
 */
export async function processRazorpayPayoutWebhookEvent(
  deps: PayoutWebhookDependencies,
  input: { eventId: string; payload: Record<string, any> }
): Promise<PayoutWebhookOutcome> {
  const { eventId, payload } = input;
  const client = await deps.db.connect();

  // Side effects that must not run inside the transaction: the journal entry
  // and the admin notification are external calls, and the settlement state is
  // not visible to them until the transaction commits.
  const afterCommit: Array<() => void | Promise<void>> = [];
  let committed = false;

  const commit = async () => {
    await client.query(
      `UPDATE provider.razorpay_payout_webhooks SET processed = TRUE WHERE event_id = $1`,
      [eventId]
    );
    await client.query('COMMIT');
    committed = true;
  };

  const rollback = async () => {
    try {
      await client.query('ROLLBACK');
    } catch (_) {
      /* connection already gone */
    }
  };

  try {
    await client.query('BEGIN');

    // ── 1. Transactional de-duplication ───────────────────────────────────
    // The row is written inside the same transaction as the settlement
    // mutation below, so it can only ever become visible together with a
    // successfully applied event.
    const claim = await client.query(
      `INSERT INTO provider.razorpay_payout_webhooks (event_id, payload, processed)
       VALUES ($1, $2::jsonb, FALSE)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING id`,
      [eventId, JSON.stringify(payload)]
    );

    if (claim.rowCount === 0) {
      // The event id was seen before. ON CONFLICT only skips once the other
      // transaction has committed, so the row below is a committed one.
      const existing = await client.query(
        `SELECT processed FROM provider.razorpay_payout_webhooks WHERE event_id = $1 FOR UPDATE`,
        [eventId]
      );
      if (existing.rows[0]?.processed === true) {
        // Already applied. Acknowledge without touching anything.
        await rollback();
        return { status: 'ACK_DUPLICATE' };
      }
      // Committed but never processed: only a row written outside this
      // transaction can look like that (an older build, or a manual insert).
      // Take it over rather than dropping the event on the floor.
      await client.query(
        `UPDATE provider.razorpay_payout_webhooks SET payload = $2::jsonb WHERE event_id = $1`,
        [eventId, JSON.stringify(payload)]
      );
    }

    const requestedEvent = String(payload?.event || 'payout.processed');
    const payoutEntity = payload?.payload?.payout?.entity || payload?.payout || {};
    const payoutId = payoutEntity.id;

    // ── 2. Downtime events are about the rails, not about one transfer ────
    // They carry no payout id and must be handled before anything else,
    // because a payout started while a bank is down only produces failures.
    if (requestedEvent === 'payout.downtime.started' || requestedEvent === 'payout.downtime.resolved') {
      const downtimeActive = requestedEvent === 'payout.downtime.started';
      const downtimeDetail =
        payoutEntity?.status_details?.description ||
        payoutEntity?.status_details?.reason ||
        null;

      await commit();
      deps.setPayoutDowntime?.(downtimeActive, downtimeDetail);
      return { status: 'ACK_DOWNTIME', downtime_active: downtimeActive };
    }

    if (!payoutId) {
      // Nothing was applied, so nothing may be recorded: the retry has to be
      // able to process this event again.
      await rollback();
      return { status: 'REJECTED', reason: 'Missing payout ID in webhook payload' };
    }

    // ── 3. Find the settlement this payout belongs to ─────────────────────
    const setRes = await client.query(
      `SELECT * FROM provider.provider_settlements
       WHERE payout_reference_id = $1 OR id = public.try_uuid($1)
       LIMIT 1`,
      [payoutId]
    );
    const settlement = setRes.rows[0];

    if (!settlement) {
      // Nothing to apply. The event is recorded so Razorpay stops retrying a
      // payout this platform does not know about.
      await commit();
      return { status: 'ACK_UNMATCHED' };
    }

    const now = new Date();

    // ── 4. Resolve the event into the state it reports ────────────────────
    // payout.updated fires on every attribute change (the UTR normally
    // arrives that way), so it is re-dispatched on the entity's own status.
    let eventType = requestedEvent;
    if (eventType === 'payout.updated') {
      const entityStatus = String(payoutEntity.status || '').toLowerCase();
      eventType =
        entityStatus === 'processed' ? 'payout.processed'
        : entityStatus === 'failed' ? 'payout.failed'
        : entityStatus === 'reversed' ? 'payout.reversed'
        : entityStatus === 'rejected' ? 'payout.rejected'
        : entityStatus === 'queued' ? 'payout.queued'
        : entityStatus === 'pending' ? 'payout.pending'
        : entityStatus === 'processing' ? 'payout.initiated'
        : 'payout.updated';
    }

    // status_details is the documented replacement for the deprecated
    // failure_reason / failure_description pair.
    const statusDetails = payoutEntity.status_details || {};
    const failureCode = payoutEntity.failure_reason || statusDetails.reason || 'PAYOUT_FAILED';
    const failureText =
      payoutEntity.failure_description ||
      statusDetails.description ||
      statusDetails.reason ||
      'RazorpayX reports the payout failed';

    const auditEntry = (action: string, notes: string) =>
      JSON.stringify([{ action, performed_by: 'system', timestamp: now.toISOString(), notes }]);

    const offsetAmount = Number(settlement.cod_offset_amount || 0);
    const journalParams = (reason: string): PayoutWebhookJournalParams => ({
      settlementId: String(settlement.id),
      providerId: settlement.provider_id,
      transferAmount: Math.max(0, Number(settlement.net_payable_amount || 0) - offsetAmount),
      codOffsetAmount: offsetAmount,
      reason,
    });

    // ── payout.processed: the money reached the beneficiary ───────────────
    if (eventType === 'payout.processed') {
      // A UTR is a bank reference. When the gateway does not send one the
      // column stays empty until a later `payout.updated` delivers it: a
      // fabricated value would poison statement reconciliation for good.
      const utr = payoutEntity.utr ? String(payoutEntity.utr) : null;

      if (settlement.status === 'paid') {
        // Already settled by an earlier delivery. The journal entry is
        // idempotent on the settlement, so re-posting it is free and repairs
        // a settlement that was marked paid without its accounting entry.
        afterCommit.push(() => deps.postJournal(journalParams('payout-processed-webhook')));
        await commit();
        return { status: 'ACK_ALREADY_PAID', settlement_status: 'paid' };
      }

      const paidRes = await client.query(
        `UPDATE provider.provider_settlements
         SET status = 'paid',
             payout_utr = COALESCE(payout_utr, $2),
             payout_completed_at = COALESCE(payout_completed_at, $3),
             payout_reference_id = COALESCE(payout_reference_id, $4),
             audit_trail = COALESCE(audit_trail, '[]'::jsonb) || $5::jsonb,
             updated_at = NOW()
         WHERE id = $1 AND status::text <> ALL($6::text[])`,
        [
          settlement.id,
          utr,
          now,
          payoutId,
          auditEntry('PAYOUT_PROCESSED_WEBHOOK', `Webhook confirmed payout completion. UTR: ${utr || 'not supplied by the gateway'}`),
          SETTLEMENT_PAYOUT_FINAL_STATUSES,
        ]
      );

      if (paidRes.rowCount === 0) {
        // The settlement reached a final status while this event was in
        // flight (reversed, cancelled or refunded). A late `payout.processed`
        // must not resurrect it.
        await commit();
        return { status: 'ACK_SUCCESS', settlement_status: 'unchanged', event: eventType, utr };
      }

      // Money left the platform account - post the payout entry. Idempotent on
      // the settlement, so this races the batch processor safely.
      afterCommit.push(() => deps.postJournal(journalParams('payout-processed-webhook')));

      await commit();
      return { status: 'ACK_SUCCESS', settlement_status: 'paid', event: eventType, utr };
    }

    // ── payout.initiated: the bank is processing the transfer ─────────────
    if (eventType === 'payout.initiated') {
      await client.query(
        `UPDATE provider.provider_settlements
         SET status = 'processing',
             payout_reference_id = COALESCE(payout_reference_id, $2),
             audit_trail = COALESCE(audit_trail, '[]'::jsonb) || $3::jsonb,
             updated_at = NOW()
         WHERE id = $1 AND status::text <> ALL($4::text[])`,
        [
          settlement.id,
          payoutId,
          auditEntry('PAYOUT_INITIATED_WEBHOOK', 'RazorpayX reported the payout as initiated (processing at the bank).'),
          SETTLEMENT_PAYOUT_UNSETTLED_STATUSES,
        ]
      );

      await client.query(
        `UPDATE provider.settlement_payout_attempts
         SET status = 'processing',
             gateway_response = COALESCE(gateway_response, '{}'::jsonb) || $2::jsonb
         WHERE settlement_id = $1`,
        [settlement.id, JSON.stringify(payoutEntity)]
      );

      await commit();
      return { status: 'ACK_SUCCESS', settlement_status: 'processing', event: eventType };
    }

    // ── payout.queued: RazorpayX is holding it (low balance / bank down) ──
    if (eventType === 'payout.queued') {
      await client.query(
        `UPDATE provider.provider_settlements
         SET status = 'processing',
             audit_trail = COALESCE(audit_trail, '[]'::jsonb) || $2::jsonb,
             updated_at = NOW()
         WHERE id = $1 AND status::text <> ALL($3::text[])`,
        [
          settlement.id,
          auditEntry(
            'PAYOUT_QUEUED_WEBHOOK',
            `RazorpayX queued the payout. Reason: ${statusDetails.reason || statusDetails.description || 'not stated'}.`
          ),
          SETTLEMENT_PAYOUT_UNSETTLED_STATUSES,
        ]
      );

      await commit();
      return { status: 'ACK_SUCCESS', settlement_status: 'processing', event: eventType };
    }

    // ── payout.pending: waiting for a human approval in the RazorpayX ────
    //    dashboard (only when Approval Workflow is enabled on the account).
    if (eventType === 'payout.pending') {
      await client.query(
        `UPDATE provider.provider_settlements
         SET status = 'processing',
             audit_trail = COALESCE(audit_trail, '[]'::jsonb) || $2::jsonb,
             updated_at = NOW()
         WHERE id = $1 AND status::text <> ALL($3::text[])`,
        [
          settlement.id,
          auditEntry('PAYOUT_PENDING_APPROVAL_WEBHOOK', 'RazorpayX is holding the payout for approval in the dashboard.'),
          SETTLEMENT_PAYOUT_UNSETTLED_STATUSES,
        ]
      );

      await commit();
      return { status: 'ACK_SUCCESS', settlement_status: 'processing', event: eventType };
    }

    // ── payout.rejected: someone on our side rejected it ─────────────────
    //    It must NOT be retried automatically - a human decided, so an admin
    //    has to look.
    if (eventType === 'payout.rejected') {
      const rejectionReason = statusDetails.description || statusDetails.reason || 'Payout rejected in the RazorpayX dashboard';

      await client.query(
        `UPDATE provider.provider_settlements
         SET status = 'held_by_admin',
             audit_trail = COALESCE(audit_trail, '[]'::jsonb) || $2::jsonb,
             updated_at = NOW()
         WHERE id = $1 AND status::text <> ALL($3::text[])`,
        [
          settlement.id,
          auditEntry('PAYOUT_REJECTED_WEBHOOK', `RazorpayX rejected the payout: ${rejectionReason}`),
          SETTLEMENT_PAYOUT_UNSETTLED_STATUSES,
        ]
      );

      await client.query(
        `UPDATE provider.settlement_payout_attempts
         SET status = 'rejected',
             error_message = $2,
             gateway_response = COALESCE(gateway_response, '{}'::jsonb) || $3::jsonb
         WHERE settlement_id = $1`,
        [settlement.id, rejectionReason, JSON.stringify(payoutEntity)]
      );

      afterCommit.push(async () => {
        await deps.notifyAdmin?.(
          'Payout rejected by RazorpayX',
          `Payout ${payoutId} for settlement ${settlement.booking_display_id || settlement.id} was rejected: ${rejectionReason}. Review it in Admin → Settlements.`,
          'settlement_alert',
          { payout_id: payoutId, settlement_id: String(settlement.id), reason: rejectionReason }
        );
      });

      await commit();
      return { status: 'ACK_SUCCESS', settlement_status: 'held_by_admin', event: eventType };
    }

    // ── payout.failed / payout.reversed: the transfer did not go through ──
    if (eventType === 'payout.failed' || eventType === 'payout.reversed') {
      const classification = classifyFailure(failureCode, failureText);

      // A payout that was already PAID and then reversed means the money left
      // and came back - the provider is still owed it, so it cannot simply be
      // marked failed and retried.
      if (eventType === 'payout.reversed' && settlement.status === 'paid') {
        const reversedRes = await client.query(
          `UPDATE provider.provider_settlements
           SET status = 'reversed',
               audit_trail = COALESCE(audit_trail, '[]'::jsonb) || $2::jsonb,
               updated_at = NOW()
           WHERE id = $1 AND status = 'paid'`,
          [settlement.id, auditEntry('PAYOUT_REVERSED_AFTER_PAID', `RazorpayX reversed an already-settled payout: ${failureText}. The amount must be recovered from the provider.`)]
        );

        if ((reversedRes.rowCount ?? 0) > 0) {
          const reversalParams = journalParams('payout-reversed-webhook');
          afterCommit.push(async () => {
            // The money came back: the books, the COD dues that were netted
            // against the payout and the partner's wallet all have to be
            // unwound. Every step is idempotent, so a repeated delivery of
            // this event does not apply any of them twice.
            await deps.recoverReversal?.({
              settlementId: String(settlement.id),
              providerId: settlement.provider_id,
              transferAmount: reversalParams.transferAmount,
              codOffsetAmount: reversalParams.codOffsetAmount,
              reason: failureText,
            });
            await deps.notifyAdmin?.(
              'Payout reversed after settlement',
              `Payout ${payoutId} for settlement ${settlement.booking_display_id || settlement.id} was reversed after it was marked paid: ${failureText}. The amount must be recovered from the provider.`,
              'settlement_alert',
              { payout_id: payoutId, settlement_id: String(settlement.id) }
            );
          });
        }

        await commit();
        return {
          status: 'ACK_SUCCESS',
          settlement_status: (reversedRes.rowCount ?? 0) > 0 ? 'reversed' : 'unchanged',
          event: eventType,
        };
      }

      const nextStatus = !classification.isRetryable ? 'held_by_admin' : 'failed';

      const failedRes = await client.query(
        `UPDATE provider.provider_settlements
         SET status = $2,
             audit_trail = COALESCE(audit_trail, '[]'::jsonb) || $3::jsonb,
             updated_at = NOW()
         WHERE id = $1 AND status::text <> ALL($4::text[])`,
        [
          settlement.id,
          nextStatus,
          auditEntry('PAYOUT_FAILED_WEBHOOK', `Webhook notification: ${classification.failureReason}`),
          SETTLEMENT_PAYOUT_UNSETTLED_STATUSES,
        ]
      );

      // Only a bank-specific failure may reject the partner's bank details. A
      // BAD_REQUEST_ERROR is our own configuration (account number, mode,
      // purpose, narration) and a compliance hold is not the bank's fault
      // either: rejecting the bank there locks a partner out over a problem
      // we have to fix.
      if (classification.bankFailure) {
        await client.query(
          `UPDATE provider.provider_bank_details
           SET status = 'rejected',
               updated_at = NOW()
           WHERE provider_id = $1`,
          [settlement.provider_id]
        );
      }

      await client.query(
        `UPDATE provider.settlement_payout_attempts
         SET status = 'failed',
             error_message = $2,
             gateway_response = COALESCE(gateway_response, '{}'::jsonb) || $3::jsonb
         WHERE settlement_id = $1`,
        [settlement.id, classification.failureReason, JSON.stringify(payoutEntity)]
      );

      await commit();
      // The write is guarded: a settlement that already reached a final
      // status (reversed, cancelled, refunded) keeps it. The outcome has to
      // report what really happened, not what was intended.
      return {
        status: 'ACK_SUCCESS',
        settlement_status: (failedRes.rowCount ?? 0) > 0 ? nextStatus : 'unchanged',
        event: eventType,
      };
    }

    // ── payout.updated with a state we do not model yet ──────────────────
    //    Keep the UTR if one arrived and record what the gateway said. The
    //    first real UTR wins, so an existing bank reference is never replaced.
    if (payoutEntity.utr) {
      await client.query(
        `UPDATE provider.provider_settlements
         SET payout_utr = COALESCE(payout_utr, $2),
             audit_trail = COALESCE(audit_trail, '[]'::jsonb) || $3::jsonb,
             updated_at = NOW()
         WHERE id = $1 AND status::text <> ALL($4::text[])`,
        [
          settlement.id,
          String(payoutEntity.utr),
          auditEntry('PAYOUT_UPDATED_WEBHOOK', `RazorpayX sent a payout update (status: ${payoutEntity.status || 'unknown'}). UTR: ${payoutEntity.utr}.`),
          SETTLEMENT_PAYOUT_FINAL_STATUSES,
        ]
      );
    }

    await commit();
    return {
      status: 'ACK_SUCCESS',
      settlement_status: settlement.status,
      event: eventType,
    };
  } catch (error: any) {
    // Nothing was applied: the de-duplication row rolls back with the
    // settlement mutation, so Razorpay's retry is processed again instead of
    // being acknowledged as a duplicate.
    await rollback();
    throw error;
  } finally {
    // Side effects run after the commit, never inside the transaction: they
    // are external calls and the state they describe is only visible once the
    // transaction is durable. A failure here must not undo an applied event,
    // and a rolled-back event must not publish anything.
    if (committed) {
      for (const effect of afterCommit) {
        try {
          await effect();
        } catch (effectErr: any) {
          console.error('[Payout Webhook] Post-commit effect failed:', effectErr?.message);
        }
      }
    }
    client.release();
  }
}

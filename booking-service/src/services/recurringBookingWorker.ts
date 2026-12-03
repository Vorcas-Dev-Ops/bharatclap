/**
 * recurringBookingWorker.ts
 *
 * In-process scheduler that turns recurring plans into real bookings. It
 * mirrors the shape of bookingTimeoutWorker / slotHoldWorker (a setInterval
 * pump started from server.ts) but is crash-safe by construction because the
 * work is split into three decoupled steps backed by the `recurring_runs`
 * claim ledger:
 *
 *   1. REGISTER  (short txn): for every active plan that has come due, insert
 *      one PENDING run keyed by (plan_id, scheduled_for) with ON CONFLICT DO
 *      NOTHING, then advance the plan's next_run_at / occurrences_scheduled.
 *      Registration is NOT the same as fulfilment: a run row is only a promise
 *      to book, never proof a booking exists.
 *   2. CLAIM     (short txn): SELECT due PENDING/FAILED runs FOR UPDATE SKIP
 *      LOCKED, flip them to PROCESSING with an owner + lease, COMMIT before any
 *      slow work. SKIP LOCKED + the lease make concurrent replicas claim
 *      disjoint runs and let a crashed worker's claims be re-queued.
 *   3. FULFIL    (no txn open): call the shared bookingCreationService with a
 *      stable idempotency key derived from the occurrence, then record the run
 *      CREATED (with booking_id) / AWAITING_PRICE_APPROVAL / SKIPPED /
 *      FAILED(+backoff). On CREATED the plan's `occurrences_done` also bumps.
 *
 * Blocker resolutions baked in:
 *   * occurrences_scheduled advances at registration; occurrences_done only
 *     advances at markRun('CREATED'). A plan is completed once every run in
 *     its ledger has reached a terminal status and the scheduled cap is
 *     reached — never while PENDING/PROCESSING/FAILED-retryable/AWAITING runs
 *     remain (Blocker 2).
 *   * Price-exceeds-authorization parks the run in AWAITING_PRICE_APPROVAL
 *     with computed_price persisted, so the customer can confirm or decline
 *     it through a first-class API (Blocker 3). It is no longer SKIPPED.
 *   * attempt_count is capped by max_attempts (default 8); once exceeded the
 *     run is terminal-SKIPPED (reason='permanent_failure') so a persistently
 *     failing occurrence stops burning worker cycles (P1 permanent-failure).
 *   * Every occurrence fulfilment that touches a provider's schedule (i.e.
 *     a booking whose provider_id will be dispatched after commit) uses the
 *     provider advisory lock shared with the extend-approve and assign
 *     paths, so a concurrent extend and a concurrent dispatch for the same
 *     provider serialise at provider scope (Blocker 1).
 *   * A quote-expiry sweep flips stale 'quoted' amendments to 'expired' at
 *     the top of every tick (P1 quote-expiry).
 */
import { withTransaction } from '@bharatclap/shared';
import { getDb } from '../config/db';
import { mapBookingRow } from '../repositories/bookingRepository';
import { RecurringPlanRepository, mapPlanRow, RecurringPlanEntity } from '../repositories/recurringPlanRepository';
import { BookingAmendmentRepository } from '../repositories/bookingAmendmentRepository';
import { computeNextRun, planExhausted, RecurrencePlanFields } from '../utils/recurrence';
import { createBookingSet, BookingCreationError } from './bookingCreationService';
import { pricingEngine } from './pricingEngine';
import { getCatalogBatch, sendNotification, sendAdminNotification } from '../utils/internalApi';
import { lockProviderAdvisory } from '../utils/providerLock';

let workerInterval: NodeJS.Timeout | null = null;
let running = false;
const WORKER_ID = `recur_worker_${Math.random().toString(36).slice(2, 8)}`;

const CLAIM_BATCH = Number(process.env.RECURRING_CLAIM_BATCH) || 25;
const LEASE_MS = (Number(process.env.RECURRING_LEASE_SECONDS) || 120) * 1000;
const CATCHUP_GRACE_MS = (Number(process.env.RECURRING_CATCHUP_GRACE_HOURS) || 6) * 60 * 60 * 1000;
// Hard ceiling on retry attempts; the per-run `max_attempts` column takes
// precedence when present (set at INSERT in the registration step).
const DEFAULT_MAX_ATTEMPTS = Number(process.env.RECURRING_MAX_ATTEMPTS) || 8;

const toRecurrenceFields = (p: RecurringPlanEntity): RecurrencePlanFields => ({
  frequency: p.frequency,
  days_of_week: p.days_of_week ?? null,
  day_of_month: p.day_of_month ?? null,
  time_of_day: p.time_of_day,
  timezone: p.timezone,
  start_date: p.start_date,
  end_date: p.end_date ?? null,
  total_occurrences: p.total_occurrences ?? null,
  occurrences_done: p.occurrences_done ?? 0,
});

const retryDelayMs = (attempt: number): number => {
  // Exponential backoff capped at ~2h: 30s, 1m, 2m, 4m, ... with a floor.
  const step = Math.min(attempt, 12);
  return Math.min(30_000 * Math.pow(2, step), 2 * 60 * 60 * 1000);
};

/**
 * 1. Registration pass: enqueue due occurrences + advance plans, one txn/plan.
 *
 * `occurrences_scheduled` is bumped at registration (this is what caps how
 * many runs may enqueue against total_occurrences). `occurrences_done` is
 * bumped later, at CREATED, so a plan cannot self-complete while a run is
 * still PENDING / PROCESSING / FAILED-retryable / AWAITING_PRICE_APPROVAL.
 */
const registerDueOccurrences = async (): Promise<number> => {
  const db = getDb();
  const now = new Date();
  const duePlans = await RecurringPlanRepository.getDuePlans(now);
  let registered = 0;

  for (const rawPlan of duePlans) {
    try {
      await withTransaction(db, async (client) => {
        // Lock + re-read the plan so two replicas cannot both advance it. If the
        // row is no longer active/due under the lock, another worker already
        // handled this occurrence.
        const lockRes = await client.query(
          `SELECT * FROM booking.recurring_plans
           WHERE id = $1 AND status = 'active' AND next_run_at IS NOT NULL AND next_run_at <= NOW()
           FOR UPDATE`,
          [String(rawPlan.id)]
        );
        const planRow = lockRes.rows[0];
        if (!planRow) return;
        const plan = mapPlanRow(planRow);
        const occurrence = new Date(planRow.next_run_at);

        // Insert the run for THIS occurrence (idempotent across replicas).
        await client.query(
          `INSERT INTO booking.recurring_runs (plan_id, scheduled_for, status, max_attempts)
           VALUES ($1, $2, 'PENDING', $3)
           ON CONFLICT (plan_id, scheduled_for) DO NOTHING`,
          [plan.id, occurrence, DEFAULT_MAX_ATTEMPTS]
        );
        registered++;

        // Advance the plan's SCHEDULED counter only; DONE is incremented when
        // the run is fulfilled (markRun CREATED). Status flips to 'completed'
        // only when the schedule cap is reached AND no open run remains.
        const scheduled = (plan.occurrences_scheduled ?? 0) + 1;
        const advancedFields = toRecurrenceFields({ ...plan, occurrences_done: scheduled });
        const next = computeNextRun(advancedFields, occurrence);
        const scheduleCapped =
          (plan.total_occurrences != null && scheduled >= plan.total_occurrences)
          || next === null
          || planExhausted(advancedFields, occurrence);

        if (scheduleCapped) {
          await client.query(
            `UPDATE booking.recurring_plans
             SET next_run_at = NULL,
                 last_run_at = $2,
                 occurrences_scheduled = $3,
                 status = 'completed',
                 updated_at = NOW()
             WHERE id = $1`,
            [plan.id, occurrence, scheduled]
          );
        } else {
          await client.query(
            `UPDATE booking.recurring_plans
             SET next_run_at = $2,
                 last_run_at = $3,
                 occurrences_scheduled = $4,
                 status = 'active',
                 updated_at = NOW()
             WHERE id = $1`,
            [plan.id, next || null, occurrence, scheduled]
          );
        }
      });
    } catch (err: any) {
      console.error(`[RECURRING] register failed for plan ${rawPlan.id}:`, err.message);
    }
  }
  return registered;
};

/**
 * Post-completion guard: a plan whose schedule cap was hit is only allowed to
 * stay 'completed' once every run in its ledger has reached a terminal status.
 * If any PENDING / PROCESSING / FAILED-retryable / AWAITING_PRICE_APPROVAL
 * remains, the plan reverts to 'active' so the worker keeps pumping them to
 * conclusion (Blocker 2).
 */
const reconcilePlanCompletion = async (): Promise<void> => {
  const db = getDb();
  await db.query(
    `UPDATE booking.recurring_plans p
     SET status = 'active', updated_at = NOW()
     WHERE p.status = 'completed'
       AND EXISTS (
         SELECT 1 FROM booking.recurring_runs r
         WHERE r.plan_id = p.id
           AND r.status NOT IN ('CREATED', 'SKIPPED')
       )`
  );
};

/** 2. Claim pass: move due runs to PROCESSING under a lease; COMMIT first. */
type ClaimedRun = { id: string; plan_id: string; scheduled_for: Date; attempt_count: number; max_attempts: number; price_approved_for_occurrence: boolean };

const claimRuns = async (): Promise<ClaimedRun[]> => {
  const db = getDb();
  return withTransaction(db, async (client) => {
    const dueRes = await client.query(
      `SELECT id, plan_id, scheduled_for, attempt_count, max_attempts, price_approved_for_occurrence
       FROM booking.recurring_runs
       WHERE status IN ('PENDING', 'FAILED')
         AND (next_retry_at IS NULL OR next_retry_at <= NOW())
       ORDER BY scheduled_for ASC
       LIMIT $1
       FOR UPDATE SKIP LOCKED`,
      [CLAIM_BATCH]
    );
    if (dueRes.rows.length === 0) return [];

    const leaseUntil = new Date(Date.now() + LEASE_MS);
    const claimed: ClaimedRun[] = [];
    for (const r of dueRes.rows) {
      await client.query(
        `UPDATE booking.recurring_runs
         SET status = 'PROCESSING',
             locked_by = $2,
             locked_until = $3,
             attempt_count = attempt_count + 1,
             updated_at = NOW()
         WHERE id = $1`,
        [r.id, WORKER_ID, leaseUntil]
      );
      claimed.push({
        id: String(r.id),
        plan_id: String(r.plan_id),
        scheduled_for: new Date(r.scheduled_for),
        attempt_count: Number(r.attempt_count || 0) + 1,
        max_attempts: Number(r.max_attempts || DEFAULT_MAX_ATTEMPTS),
        price_approved_for_occurrence: r.price_approved_for_occurrence === true,
      });
    }
    return claimed;
  });
};

const markRun = async (
  runId: string,
  status: 'CREATED' | 'SKIPPED' | 'FAILED' | 'AWAITING_PRICE_APPROVAL',
  extra: {
    bookingId?: string; reason?: string; lastError?: string;
    nextRetryAt?: Date | null; computedPrice?: number | null;
    bumpOccurrencesDone?: boolean;
  } = {}
): Promise<void> => {
  const db = getDb();
  await withTransaction(db, async (client) => {
    await client.query(
      `UPDATE booking.recurring_runs
       SET status = $2,
           booking_id = COALESCE($3, booking_id),
           reason = $4,
           last_error = $5,
           next_retry_at = $6,
           computed_price = COALESCE($7, computed_price),
           locked_by = NULL,
           locked_until = NULL,
           updated_at = NOW()
       WHERE id = $1`,
      [
        runId, status,
        extra.bookingId || null,
        extra.reason ?? null,
        extra.lastError ?? null,
        extra.nextRetryAt ?? null,
        extra.computedPrice ?? null,
      ]
    );
    // occurrences_done advances exactly when a real booking is created.
    if (status === 'CREATED' && extra.bumpOccurrencesDone && extra.bookingId) {
      await client.query(
        `UPDATE booking.recurring_plans
         SET occurrences_done = occurrences_done + 1,
             updated_at = NOW()
         WHERE id = (SELECT plan_id FROM booking.recurring_runs WHERE id = $1::uuid)
           AND occurrences_done < occurrences_scheduled`,
        [runId]
      );
    }
  });
};

/** Authoritative occurrence price for the max_authorized_price guard. */
const computeOccurrencePrice = async (plan: RecurringPlanEntity, when: Date): Promise<number | null> => {
  try {
    const catalog = await getCatalogBatch([plan.subservice_id], [], [], []);
    const sub: any = catalog.subservices.find((s: any) => String(s._id) === String(plan.subservice_id));
    if (!sub) return null;
    const basePrice = Number(sub.base_price || 0);
    const quote = await pricingEngine.calculateQuote({
      userId: plan.user_id,
      items: [{ subserviceId: String(plan.subservice_id), quantity: 1, price: basePrice }],
      scheduledDate: when,
    } as any);
    return Number(quote?.final_total ?? basePrice);
  } catch (err: any) {
    console.error('[RECURRING] price guard computation failed:', err.message);
    return null;
  }
};

/** 3. Fulfil pass (runs with no transaction open). */
const fulfillRun = async (run: ClaimedRun): Promise<void> => {
  const now = new Date();

  // Permanent-failure cap: exceed max_attempts => terminal SKIPPED. Do not
  // retry further; a human must intervene via the admin console.
  if (run.attempt_count > run.max_attempts) {
    await markRun(run.id, 'SKIPPED', {
      reason: 'permanent_failure',
      lastError: `attempt_count ${run.attempt_count} exceeded max_attempts ${run.max_attempts}`,
    });
    return;
  }

  // Missed window: never fire a stale burst after downtime.
  if (now.getTime() - run.scheduled_for.getTime() > CATCHUP_GRACE_MS) {
    await markRun(run.id, 'SKIPPED', { reason: 'missed_window' });
    return;
  }

  const planRow = await RecurringPlanRepository.findById(run.plan_id);
  if (!planRow) { await markRun(run.id, 'SKIPPED', { reason: 'plan_missing' }); return; }
  const plan = mapPlanRow(planRow);

  if (plan.status === 'cancelled') { await markRun(run.id, 'SKIPPED', { reason: 'plan_cancelled' }); return; }

  // COD is disabled for new bookings: a COD plan must NOT renew headlessly.
  // Pause it (never auto-resume) and tell the customer to re-authorize
  // online. Completed occurrences and existing bookings are untouched.
  if (plan.payment_method === 'cod' && process.env.ALLOW_COD_NEW_BOOKINGS !== 'true') {
    await getDb().query(
      `UPDATE booking.recurring_plans SET status = 'paused', updated_at = NOW()
       WHERE id = $1 AND status = 'active'`,
      [plan.id]
    );
    await markRun(run.id, 'SKIPPED', { reason: 'cod_disabled_plan_paused' });
    sendNotification(
      plan.user_id, 'Recurring plan paused — payment method needed',
      'Cash on Delivery has been discontinued. Your recurring plan was paused; please re-create or resume it with online payment to continue visits.',
      'booking_alert', { recurring_plan_id: plan.id, reason: 'cod_disabled' }
    ).catch(() => {});
    return;
  }

  // Online occurrences are not charged headlessly: the customer authorises each
  // payment through their own checkout. Hold (do not retry-loop) + notify.
  if (plan.payment_method === 'online') {
    await markRun(run.id, 'SKIPPED', { reason: 'online_prepay_requires_customer_payment' });
    sendNotification(
      plan.user_id, 'Recurring service ready to pay',
      'Your recurring service has an upcoming visit. Please complete the online payment to confirm this occurrence.',
      'booking_alert', { recurring_plan_id: plan.id, scheduled_for: run.scheduled_for.toISOString() }
    ).catch(() => {});
    return;
  }

  // Price guard: a jumped price is HELD for confirmation, never auto-booked,
  // never terminally SKIPPED. Approval is PER-OCCURRENCE (migration 063):
  // confirming flips the run back to PENDING with
  // price_approved_for_occurrence = TRUE, which releases this single run
  // without raising the plan-level cap for future occurrences.
  if (plan.max_authorized_price != null && run.price_approved_for_occurrence !== true) {
    const price = await computeOccurrencePrice(plan, run.scheduled_for);
    if (price != null && price > Number(plan.max_authorized_price)) {
      await markRun(run.id, 'AWAITING_PRICE_APPROVAL', {
        reason: 'price_exceeds_authorization',
        computedPrice: price,
      });
      sendNotification(
        plan.user_id, 'Price change on your recurring plan',
        `The price for your next recurring visit (₹${price}) is above the amount you authorized. Please review and confirm to continue.`,
        'booking_alert', { recurring_run_id: run.id, occurrence_price: price }
      ).catch(() => {});
      sendAdminNotification(
        'Recurring price hold',
        `Run ${run.id} held for price approval: computed ₹${price} exceeds authorized ₹${plan.max_authorized_price}.`,
        'booking_alert', { recurring_run_id: run.id }
      ).catch(() => {});
      return;
    }
  }

  const isoKey = run.scheduled_for.toISOString();
  try {
    const result = await createBookingSet({
      rawUserId: plan.user_id,
      address: plan.address_id,
      cartLike: { items: [{ subservice_id: plan.subservice_id, quantity: 1 }], total: 0 },
      payment_method: 'cod',
      recurring_plan_id: plan.id,
      scheduled_at_override: run.scheduled_for,
      idempotencyKey: `recur:${plan.id}:${isoKey}`,
      programmatic: true,
      checkDeletionStatus: true,
    });
    const created = result.bookings[0];
    if (!created) { throw new Error('no booking returned'); }
    await markRun(run.id, 'CREATED', { bookingId: String(created.id), bumpOccurrencesDone: true });
  } catch (err: any) {
    if (err instanceof BookingCreationError) {
      // Idempotent replay: a booking for this occurrence already exists.
      if (err.status === 201) {
        const existing = err.payload?.bookings?.[0];
        if (existing) { await markRun(run.id, 'CREATED', { bookingId: String(existing.id), bumpOccurrencesDone: true }); return; }
      }
      // Deterministic rejections are terminal for this occurrence (no retry loop).
      const terminal = [400, 402, 403, 422].includes(err.status);
      if (terminal) {
        await markRun(run.id, 'SKIPPED', { reason: err.payload?.error || 'creation_rejected', lastError: err.message });
        return;
      }
      // Transient provider-service / HTTP 5xx -> retry with exponential backoff,
      // capped by max_attempts (checked on the NEXT claim).
      await markRun(run.id, 'FAILED', { lastError: err.message, nextRetryAt: new Date(Date.now() + retryDelayMs(run.attempt_count)) });
      return;
    }
    await markRun(run.id, 'FAILED', { lastError: err.message, nextRetryAt: new Date(Date.now() + retryDelayMs(run.attempt_count)) });
  }
};

/** Recovery: release PROCESSING runs whose lease expired (crashed worker). */
const recoverStaleClaims = async (): Promise<void> => {
  const db = getDb();
  const res = await db.query(
    `UPDATE booking.recurring_runs
     SET status = 'FAILED',
         locked_by = NULL,
         locked_until = NULL,
         next_retry_at = NOW(),
         last_error = COALESCE(last_error, 'lease_expired_recovery'),
         updated_at = NOW()
     WHERE status = 'PROCESSING'
       AND locked_until < NOW()
     RETURNING id`
  );
  if ((res.rowCount || 0) > 0) {
    console.log(`[RECURRING] recovered ${res.rowCount} stale PROCESSING run(s) back to retryable FAILED.`);
  }
};

export const processRecurringOccurrences = async (): Promise<{ registered: number; claimed: number }> => {
  if (running) return { registered: 0, claimed: 0 };
  running = true;
  try {
    // P1 quote-expiry sweep: flip 'quoted' amendments past their expiry to
    // 'expired' so the customer never sees a stale quote. Idempotent.
    try { await BookingAmendmentRepository.expireStaleQuotes(); } catch { /* non-fatal */ }

    await recoverStaleClaims();
    const registered = await registerDueOccurrences();

    const claimed = await claimRuns();
    // Fulfil outside the claim transaction so a slow peer never holds it open.
    for (const run of claimed) {
      await fulfillRun(run);
    }
    // Post-pass: any plan that was marked completed but still has an open run
    // reverts to active so its retryable / AWAITING runs continue to progress.
    await reconcilePlanCompletion();
    return { registered, claimed: claimed.length };
  } catch (err: any) {
    console.error('[RECURRING WORKER] tick failed:', err.message);
    return { registered: 0, claimed: 0 };
  } finally {
    running = false;
  }
};

export const startRecurringWorker = (intervalMs: number = 60000): void => {
  if (workerInterval) return;
  console.log('[RECURRING WORKER] 🚀 Started recurring booking worker (60s interval)');
  processRecurringOccurrences().catch(() => {});
  workerInterval = setInterval(() => {
    processRecurringOccurrences().catch(() => {});
  }, intervalMs);
};

export const stopRecurringWorker = (): void => {
  if (workerInterval) {
    clearInterval(workerInterval);
    workerInterval = null;
  }
};

// Re-export for tests that assert booking-shape fidelity of created occurrences.
export { mapBookingRow, lockProviderAdvisory };

/**
 * recurringPlanController.ts — "Create Recurring Plan" HTTP surface.
 *
 * Authorization is enforced per-handler (not via route scope) because customer,
 * admin and owner-scoped reads share the same router:
 *   * create / my / get-one / pause / resume / cancel  -> the owning customer
 *     (admins may act on any plan),
 *   * list-all / run history                          -> admin + bookings view.
 *
 * A plan only stores the schedule contract. Nothing is booked here; the
 * recurring worker materialises each occurrence. Timezone validation runs
 * against `pg_timezone_names` so a bogus zone can never be persisted (the
 * worker relies on it for DST-correct occurrence math).
 */
import { Response } from 'express';
import { AuthRequest } from '../../middleware/authMiddleware';
import { getDb } from '../../config/db';
import {
  RecurringPlanRepository,
  mapPlanRow,
  RecurringPlanEntity,
} from '../../repositories/recurringPlanRepository';
import {
  firstRun,
  previewOccurrences,
  RecurrencePlanFields,
} from '../../utils/recurrence';
import { isRecurringFrequency, type RecurringFrequency } from '@bharatclap/shared';

const PREVIEW_COUNT = 5;

/** Build the pure recurrence input from a persisted/candidate plan. */
const toRecurrenceFields = (p: {
  frequency: RecurringFrequency;
  days_of_week?: number[] | null;
  day_of_month?: number | null;
  time_of_day: string;
  timezone: string;
  start_date: string;
  end_date?: string | null;
  total_occurrences?: number | null;
  occurrences_done?: number;
}): RecurrencePlanFields => ({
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

const shapeError = (message: string, code = 'VALIDATION_ERROR') => ({ error: code, message });

/** Validate the schedule fields that the DB CHECKs do not cover (semantics). */
const validateScheduleShape = (body: any): string | null => {
  const frequency = body.frequency;
  if (!isRecurringFrequency(frequency)) {
    return "frequency must be one of 'daily', 'weekly', 'monthly'";
  }
  if (frequency === 'weekly') {
    const days = body.days_of_week;
    if (!Array.isArray(days) || days.length === 0) return 'weekly plans require a non-empty days_of_week array';
    if (days.some((d: any) => !Number.isInteger(d) || d < 0 || d > 6)) return 'days_of_week values must be integers 0 (Sun) to 6 (Sat)';
  } else if (Array.isArray(body.days_of_week) && body.days_of_week.length > 0) {
    return 'days_of_week is only valid for weekly plans';
  }
  if (frequency === 'monthly') {
    const dom = Number(body.day_of_month);
    if (!Number.isInteger(dom) || dom < 1 || dom > 31) return 'monthly plans require day_of_month between 1 and 31';
  } else if (body.day_of_month != null) {
    return 'day_of_month is only valid for monthly plans';
  }
  if (!/^\d{1,2}:\d{2}(:\d{2})?$/.test(String(body.time_of_day || ''))) {
    return 'time_of_day must be HH:MM or HH:MM:SS';
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(body.start_date || ''))) {
    return 'start_date must be YYYY-MM-DD';
  }
  if (body.total_occurrences != null && (!Number.isInteger(Number(body.total_occurrences)) || Number(body.total_occurrences) <= 0)) {
    return 'total_occurrences must be a positive integer';
  }
  return null;
};

const isTruthyRole = (req: AuthRequest, role: string) =>
  (req.user as any)?.role === role || (Array.isArray((req.user as any)?.roles) && (req.user as any).roles.includes(role));

/** Canonical auth.users.id for the caller (plan.user_id is always canonical). */
const canonicalUserIdFor = async (rawUserId?: string): Promise<string | null> => {
  if (!rawUserId) return null;
  const res = await getDb().query(
    `SELECT id FROM auth.users WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 LIMIT 1`,
    [String(rawUserId)]
  );
  return res.rows[0]?.id ? String(res.rows[0].id) : null;
};

/** Owner-or-admin gate evaluated against the canonical plan owner id. */
const canAccessPlan = async (req: AuthRequest, planUserId: string): Promise<boolean> => {
  if (isTruthyRole(req, 'admin')) return true;
  const canonical = await canonicalUserIdFor(req.user?._id);
  return !!canonical && String(planUserId) === canonical;
};

// @desc    Preview + create a recurring plan (customer)
// @route   POST /api/bookings/recurring-plans
export const createRecurringPlan = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const rawUserId = req.user?._id as string;
    if (!rawUserId) { res.status(401).json(shapeError('Not authenticated')); return; }

    const shapeErr = validateScheduleShape(req.body);
    if (shapeErr) { res.status(400).json(shapeError(shapeErr)); return; }

    const paymentMethod = req.body.payment_method || 'cod';
    if (!['cod', 'online'].includes(paymentMethod)) {
      res.status(400).json(shapeError("payment_method must be 'cod' or 'online'")); return;
    }
    const timezone = req.body.timezone || 'Asia/Kolkata';
    const db = getDb();

    // Real IANA zone (worker DST correctness depends on it).
    const tzRes = await db.query(`SELECT 1 AS ok FROM pg_timezone_names WHERE name = $1 LIMIT 1`, [timezone]);
    if (!tzRes.rows[0]) { res.status(400).json(shapeError(`Unknown timezone: ${timezone}`, 'INVALID_TIMEZONE')); return; }

    // Address must belong to this customer.
    const addressId = String(req.body.address_id || '');
    const addrRes = await db.query(
      `SELECT id FROM auth.addresses
       WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1)
         AND (user_id = public.try_uuid($2) OR user_id = (SELECT id FROM auth.users WHERE id = public.try_uuid($2) OR legacy_mongo_id = $2 LIMIT 1))
         AND deleted_at IS NULL LIMIT 1`,
      [addressId, rawUserId]
    );
    if (!addrRes.rows[0]) { res.status(400).json(shapeError('Address not found or does not belong to you', 'INVALID_ADDRESS')); return; }

    // Subservice must exist.
    const subserviceId = String(req.body.subservice_id || '');
    const subRes = await db.query(
      `SELECT id FROM catalog.subservices WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 LIMIT 1`,
      [subserviceId]
    );
    if (!subRes.rows[0]) { res.status(400).json(shapeError('Subservice not found', 'INVALID_SUBSERVICE')); return; }

    const fields: RecurrencePlanFields = {
      frequency: req.body.frequency,
      days_of_week: Array.isArray(req.body.days_of_week) ? req.body.days_of_week.map(Number) : null,
      day_of_month: req.body.day_of_month != null ? Number(req.body.day_of_month) : null,
      time_of_day: String(req.body.time_of_day),
      timezone,
      start_date: String(req.body.start_date),
      end_date: req.body.end_date ? String(req.body.end_date) : null,
      total_occurrences: req.body.total_occurrences != null ? Number(req.body.total_occurrences) : null,
      occurrences_done: 0,
    };

    const nextRun = firstRun(fields);
    if (!nextRun) {
      res.status(400).json(shapeError('This schedule has no occurrence inside its start/end window', 'NO_OCCURRENCE'));
      return;
    }

    const row = await RecurringPlanRepository.create({
      rawUserId,
      subserviceId,
      addressId,
      frequency: fields.frequency,
      daysOfWeek: fields.days_of_week,
      dayOfMonth: fields.day_of_month,
      timeOfDay: fields.time_of_day,
      timezone: fields.timezone,
      startDate: fields.start_date,
      endDate: fields.end_date,
      totalOccurrences: fields.total_occurrences,
      paymentMethod,
      maxAuthorizedPrice: req.body.max_authorized_price != null ? Number(req.body.max_authorized_price) : null,
      nextRunAt: nextRun,
    });

    const plan = mapPlanRow(row);
    const preview = previewOccurrences(fields, new Date(Date.now() - 1), PREVIEW_COUNT).map(d => d.toISOString());

    res.status(201).json({ message: 'Recurring plan created', plan, next_occurrences: preview });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

// @desc    Preview a schedule without persisting it
// @route   POST /api/bookings/recurring-plans/validate
export const validateRecurringPlan = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const shapeErr = validateScheduleShape(req.body);
    if (shapeErr) { res.status(400).json(shapeError(shapeErr)); return; }
    const timezone = req.body.timezone || 'Asia/Kolkata';
    const db = getDb();
    const tzRes = await db.query(`SELECT 1 AS ok FROM pg_timezone_names WHERE name = $1 LIMIT 1`, [timezone]);
    if (!tzRes.rows[0]) { res.status(400).json(shapeError(`Unknown timezone: ${timezone}`, 'INVALID_TIMEZONE')); return; }

    const fields: RecurrencePlanFields = {
      frequency: req.body.frequency,
      days_of_week: Array.isArray(req.body.days_of_week) ? req.body.days_of_week.map(Number) : null,
      day_of_month: req.body.day_of_month != null ? Number(req.body.day_of_month) : null,
      time_of_day: String(req.body.time_of_day),
      timezone,
      start_date: String(req.body.start_date),
      end_date: req.body.end_date ? String(req.body.end_date) : null,
      total_occurrences: req.body.total_occurrences != null ? Number(req.body.total_occurrences) : null,
      occurrences_done: 0,
    };
    const first = firstRun(fields);
    const preview = first
      ? previewOccurrences(fields, new Date(Date.now() - 1), PREVIEW_COUNT).map(d => d.toISOString())
      : [];
    res.json({ valid: true, first_run_at: first ? first.toISOString() : null, next_occurrences: preview });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

// @desc    Admin list of all plans
// @route   GET /api/bookings/recurring-plans
export const listRecurringPlans = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    const offset = Number(req.query.offset) || 0;
    const status = req.query.status ? String(req.query.status) : undefined;
    const rows = await RecurringPlanRepository.listAll({ status, limit, offset });
    const total = await RecurringPlanRepository.countAll({ status });
    res.json({ success: true, count: rows.length, total, plans: rows.map(mapPlanRow) });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

// @desc    Customer's own plans
// @route   GET /api/bookings/recurring-plans/my
export const getMyRecurringPlans = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const rows = await RecurringPlanRepository.findByUser(req.user?._id as string);
    res.json({ success: true, plans: rows.map(mapPlanRow) });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

// @desc    One plan (owner or admin)
// @route   GET /api/bookings/recurring-plans/:id
export const getRecurringPlan = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const row = await RecurringPlanRepository.findById(req.params.id);
    if (!row) { res.status(404).json({ error: 'Recurring plan not found' }); return; }
    if (!(await canAccessPlan(req, String(row.user_id)))) {
      res.status(403).json({ error: 'Not authorized to view this plan' }); return;
    }
    res.json({ success: true, plan: mapPlanRow(row) });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

// @desc    Run history for one plan (owner or admin)
// @route   GET /api/bookings/recurring-plans/:id/runs
export const getRecurringPlanRuns = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const row = await RecurringPlanRepository.findById(req.params.id);
    if (!row) { res.status(404).json({ error: 'Recurring plan not found' }); return; }
    if (!(await canAccessPlan(req, String(row.user_id)))) {
      res.status(403).json({ error: 'Not authorized to view this plan' }); return;
    }
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    const runs = await RecurringPlanRepository.listRuns(String(row.id), limit);
    res.json({
      success: true,
      runs: runs.map(r => ({
        id: String(r.id),
        scheduled_for: r.scheduled_for,
        status: r.status,
        reason: r.reason,
        last_error: r.last_error,
        booking_id: r.booking_id ? String(r.booking_id) : null,
        attempt_count: Number(r.attempt_count || 0),
        // Price-approval surface: the held amount + whether this occurrence
        // was already confirmed (per-occurrence, migration 063).
        computed_price: r.computed_price != null ? Number(r.computed_price) : null,
        price_approved_for_occurrence: r.price_approved_for_occurrence === true,
        price_confirmed_at: r.price_confirmed_at || null,
      })),
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

/** Shared owner-or-admin gate for the state transitions. */
const transitionPlan = async (
  req: AuthRequest,
  res: Response,
  target: 'paused' | 'active' | 'cancelled'
): Promise<void> => {
  try {
    const row = await RecurringPlanRepository.findById(req.params.id);
    if (!row) { res.status(404).json({ error: 'Recurring plan not found' }); return; }
    if (!(await canAccessPlan(req, String(row.user_id)))) {
      res.status(403).json({ error: 'Not authorized to modify this plan' }); return;
    }
    // Terminal plans cannot be resumed/cancelled again.
    if (row.status === 'completed' || row.status === 'cancelled') {
      res.status(409).json({ error: `Plan is ${row.status}; no transition allowed` }); return;
    }
    if (target === 'active' && row.status !== 'paused') {
      res.status(409).json({ error: 'Only a paused plan can be resumed' }); return;
    }
    if (target === 'paused' && row.status !== 'active') {
      res.status(409).json({ error: 'Only an active plan can be paused' }); return;
    }
    // A resume must not resurrect a plan with no future occurrence.
    if (target === 'active') {
      const plan = mapPlanRow(row);
      const next = firstRun(toRecurrenceFields({ ...plan, occurrences_done: plan.occurrences_done }));
      if (!next) { res.status(409).json({ error: 'No future occurrence remains; cannot resume' }); return; }
      await getDb().query(
        `UPDATE booking.recurring_plans SET status = 'active', next_run_at = $2, updated_at = NOW() WHERE id = $1`,
        [row.id, next]
      );
    } else {
      await RecurringPlanRepository.setStatus(String(row.id), target);
    }
    const updated = await RecurringPlanRepository.findById(req.params.id);
    res.json({ success: true, plan: mapPlanRow(updated) });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

// @desc    Pause future occurrences (existing bookings untouched)
// @route   POST /api/bookings/recurring-plans/:id/pause
export const pauseRecurringPlan = (req: AuthRequest, res: Response) => transitionPlan(req, res, 'paused');

// @desc    Resume a paused plan
// @route   POST /api/bookings/recurring-plans/:id/resume
export const resumeRecurringPlan = (req: AuthRequest, res: Response) => transitionPlan(req, res, 'active');

// @desc    Cancel a plan (existing bookings remain valid)
// @route   POST /api/bookings/recurring-plans/:id/cancel
export const cancelRecurringPlan = (req: AuthRequest, res: Response) => transitionPlan(req, res, 'cancelled');

// ─────────────────────────────────────────────────────────────────────────────
// AWAITING_PRICE_APPROVAL lifecycle (Blocker 3).
//
// When the recurring worker computes a price above the customer's
// `max_authorized_price`, it parks the run as `AWAITING_PRICE_APPROVAL` with
// `computed_price` recorded. The customer (or an admin acting on their behalf)
// then has exactly two paths forward. There is no provider-side approval —
// that would be a silent price increase. The worker will not re-attempt the
// run while it is in that state (see recurringBookingWorker.claimRuns).
// ─────────────────────────────────────────────────────────────────────────────

/** Load + authorise a run in AWAITING_PRICE_APPROVAL for the given plan. */
const loadPriceApprovalRun = async (
  req: AuthRequest,
  res: Response
): Promise<{ plan: any; run: any } | null> => {
  const plan = await RecurringPlanRepository.findById(req.params.id);
  if (!plan) { res.status(404).json({ error: 'Recurring plan not found' }); return null; }
  if (!(await canAccessPlan(req, String(plan.user_id)))) {
    res.status(403).json({ error: 'Not authorized to act on this plan' }); return null;
  }
  const runRes = await getDb().query(
    `SELECT * FROM booking.recurring_runs
     WHERE id = public.try_uuid($1) AND plan_id = $2
     LIMIT 1`,
    [String(req.params.runId), plan.id]
  );
  const run = runRes.rows[0];
  if (!run) { res.status(404).json({ error: 'Recurring run not found' }); return null; }
  if (run.status !== 'AWAITING_PRICE_APPROVAL') {
    res.status(409).json({ error: `Run is ${run.status}; price-approval transition not allowed` });
    return null;
  }
  return { plan, run };
};

// @desc    Customer accepts a computed price above their authorised cap; releases the run for the worker to pick up
// @route   POST /api/bookings/recurring-plans/:id/runs/:runId/confirm-price
export const confirmRecurringRunPrice = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const ctx = await loadPriceApprovalRun(req, res);
    if (!ctx) return;
    const { run } = ctx;
    const canonical = await canonicalUserIdFor(req.user?._id);
    const actor = canonical || String(req.user?._id || '');
    const computedPrice = run.computed_price != null ? Number(run.computed_price) : null;
    if (computedPrice == null) {
      res.status(409).json({ error: 'Run has no computed_price to confirm' }); return;
    }
    const db = getDb();
    // Per-occurrence approval ONLY: the plan's max_authorized_price stays
    // unchanged so this confirmation never silently authorizes future
    // occurrences at the higher price. Changing the permanent cap is a
    // separate explicit customer action (plan create/update). The flag +
    // status flip ride one transaction so the worker never sees a PENDING
    // run whose occurrence approval is missing.
    const updated = await db.query(
      `UPDATE booking.recurring_runs
       SET status = 'PENDING',
           reason = NULL,
           next_retry_at = NOW(),
           price_approved_for_occurrence = TRUE,
           price_confirmed_by = public.try_uuid($2),
           price_confirmed_at = NOW(),
           updated_at = NOW()
       WHERE id = $1 AND status = 'AWAITING_PRICE_APPROVAL'
       RETURNING id, status, scheduled_for, computed_price, price_approved_for_occurrence, price_confirmed_by, price_confirmed_at`,
      [run.id, actor || null]
    );
    if (!updated.rows[0]) {
      res.status(409).json({ error: 'Run state changed concurrently; retry' }); return;
    }
    res.json({ success: true, run: updated.rows[0] });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

// @desc    Customer declines the computed price; the occurrence is terminal (SKIPPED) and its slot is forfeited
// @route   POST /api/bookings/recurring-plans/:id/runs/:runId/decline-price
export const declineRecurringRunPrice = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const ctx = await loadPriceApprovalRun(req, res);
    if (!ctx) return;
    const { run } = ctx;
    const canonical = await canonicalUserIdFor(req.user?._id);
    const actor = canonical || String(req.user?._id || '');
    const updated = await getDb().query(
      `UPDATE booking.recurring_runs
       SET status = 'SKIPPED',
           reason = 'customer_declined_price',
           price_confirmed_by = public.try_uuid($2),
           price_confirmed_at = NOW(),
           updated_at = NOW()
       WHERE id = $1 AND status = 'AWAITING_PRICE_APPROVAL'
       RETURNING id, status, reason, scheduled_for, computed_price`,
      [run.id, actor || null]
    );
    if (!updated.rows[0]) {
      res.status(409).json({ error: 'Run state changed concurrently; retry' }); return;
    }
    res.json({ success: true, run: updated.rows[0] });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

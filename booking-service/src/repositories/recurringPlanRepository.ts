/**
 * recurringPlanRepository.ts
 *
 * Data-access layer for `booking.recurring_plans` (the schedule contract) and
 * `booking.recurring_runs` (the crash-safe claim ledger). Every method accepts
 * an optional executor so the recurring worker can run its registration/claim
 * statements inside a single transaction while controllers use the pool.
 *
 * The identity idiom (UUID | legacy_mongo_id) is resolved through correlated
 * subqueries so a caller may pass either form; the columns themselves are UUID
 * with FKs to auth.users / catalog.subservices / auth.addresses (061).
 */
import { getDb } from '../config/db';
import { RecurrencePlanFields } from '../utils/recurrence';
import type { RecurringFrequency } from '@bharatclap/shared';

/** Something that can run a parameterised query: the pg Pool or a PoolClient. */
export interface Queryable {
  query: (sql: string, params?: any[]) => Promise<any>;
}

const dbOr = (executor?: Queryable): Queryable => executor || getDb();

export interface CreateRecurringPlanInput {
  rawUserId: string;
  subserviceId: string;
  addressId: string;
  frequency: RecurringFrequency;
  daysOfWeek?: number[] | null;
  dayOfMonth?: number | null;
  /** 'HH:MM' or 'HH:MM:SS' (local to `timezone`). */
  timeOfDay: string;
  timezone: string;
  /** 'YYYY-MM-DD'. */
  startDate: string;
  endDate?: string | null;
  totalOccurrences?: number | null;
  paymentMethod: 'cod' | 'online';
  maxAuthorizedPrice?: number | null;
  /** Already-computed first occurrence instant (UTC) or null if none in window. */
  nextRunAt: Date | null;
}

/** Canonical plan row shaped for recurrence math + API responses. */
export interface RecurringPlanEntity extends RecurrencePlanFields {
  id: string;
  user_id: string;
  subservice_id: string;
  address_id: string;
  payment_method: 'cod' | 'online';
  max_authorized_price: number | null;
  status: 'active' | 'paused' | 'completed' | 'cancelled';
  next_run_at: string | null;
  last_run_at: string | null;
  // Registration advances `occurrences_scheduled` (a promise the worker will
  // run this occurrence); fulfilment advances `occurrences_done` (a real
  // booking exists). A plan may move to 'completed' only when scheduled >=
  // total AND every run has reached CREATED/SKIPPED.
  occurrences_scheduled?: number;
  created_at: string;
  updated_at: string;
  // Present only on rows fetched through the admin list (LEFT JOIN); other
  // callers keep the pure schedule shape and can ignore these.
  customer_name?: string | null;
  customer_phone?: string | null;
  subservice_name?: string | null;
}

const toIntList = (v: any): number[] | null => {
  if (v == null) return null;
  if (Array.isArray(v)) return v.map(Number);
  // pg returns smallint[] as a JS array; guard against a "{1,2,3}" text form.
  const m = String(v).match(/\d+/g);
  return m ? m.map(Number) : null;
};

export const mapPlanRow = (row: any): RecurringPlanEntity => ({
  id: String(row.id),
  user_id: String(row.user_id),
  subservice_id: String(row.subservice_id),
  address_id: String(row.address_id),
  frequency: row.frequency,
  days_of_week: toIntList(row.days_of_week),
  day_of_month: row.day_of_month != null ? Number(row.day_of_month) : null,
  time_of_day: row.time_of_day,
  timezone: row.timezone,
  start_date: row.start_date instanceof Date
    ? row.start_date.toISOString().slice(0, 10)
    : String(row.start_date).slice(0, 10),
  end_date: row.end_date == null ? null
    : (row.end_date instanceof Date ? row.end_date.toISOString().slice(0, 10) : String(row.end_date).slice(0, 10)),
  total_occurrences: row.total_occurrences != null ? Number(row.total_occurrences) : null,
  occurrences_done: Number(row.occurrences_done || 0),
  occurrences_scheduled: Number(row.occurrences_scheduled || 0),
  payment_method: row.payment_method,
  max_authorized_price: row.max_authorized_price != null ? Number(row.max_authorized_price) : null,
  status: row.status,
  next_run_at: row.next_run_at ? new Date(row.next_run_at).toISOString() : null,
  last_run_at: row.last_run_at ? new Date(row.last_run_at).toISOString() : null,
  created_at: row.created_at,
  updated_at: row.updated_at,
  customer_name: row.customer_name ?? null,
  customer_phone: row.customer_phone ?? null,
  subservice_name: row.subservice_name ?? null,
});

export const RecurringPlanRepository = {
  async create(input: CreateRecurringPlanInput, executor?: Queryable): Promise<any> {
    const db = dbOr(executor);
    const res = await db.query(
      `INSERT INTO booking.recurring_plans (
         user_id, subservice_id, address_id, frequency, days_of_week, day_of_month,
         time_of_day, timezone, start_date, end_date, total_occurrences,
         payment_method, max_authorized_price, status, next_run_at
       ) VALUES (
         (SELECT id FROM auth.users WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 LIMIT 1),
         (SELECT id FROM catalog.subservices WHERE id = public.try_uuid($2) OR legacy_mongo_id = $2 LIMIT 1),
         (SELECT id FROM auth.addresses WHERE id = public.try_uuid($3) OR legacy_mongo_id = $3 LIMIT 1),
         $4, $5::smallint[], $6, $7::time, $8, $9::date, $10::date, $11,
         $12, $13, 'active', $14
       ) RETURNING *`,
      [
        input.rawUserId, input.subserviceId, input.addressId,
        input.frequency,
        Array.isArray(input.daysOfWeek) && input.daysOfWeek.length > 0
          ? input.daysOfWeek.map(Number) : null,
        input.dayOfMonth ?? null,
        input.timeOfDay, input.timezone,
        input.startDate, input.endDate || null, input.totalOccurrences ?? null,
        input.paymentMethod, input.maxAuthorizedPrice ?? null,
        input.nextRunAt,
      ]
    );
    return res.rows[0];
  },

  async findById(id: string, executor?: Queryable): Promise<any> {
    const db = dbOr(executor);
    const res = await db.query(
      `SELECT * FROM booking.recurring_plans
       WHERE id = public.try_uuid($1)
          OR id = (SELECT p.id FROM booking.recurring_plans p
                   JOIN auth.users u ON u.id = p.user_id
                   WHERE u.legacy_mongo_id = $1 LIMIT 1)
       LIMIT 1`,
      [String(id)]
    );
    return res.rows[0] || null;
  },

  async findByUser(rawUserId: string, executor?: Queryable): Promise<any[]> {
    const db = dbOr(executor);
    const res = await db.query(
      `SELECT p.*, ss.subservice_name
       FROM booking.recurring_plans p
       LEFT JOIN catalog.subservices ss ON ss.id = p.subservice_id
       WHERE p.user_id = public.try_uuid($1)
          OR p.user_id = (SELECT id FROM auth.users WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 LIMIT 1)
       ORDER BY p.created_at DESC`,
      [String(rawUserId)]
    );
    return res.rows;
  },

  /** Admin list. Optional status filter, capped + offset pagination. */
  async listAll(opts: { status?: string; limit: number; offset: number }, executor?: Queryable): Promise<any[]> {
    const db = dbOr(executor);
    const params: any[] = [];
    let where = '';
    if (opts.status) { where = 'WHERE p.status = $1'; params.push(opts.status); }
    params.push(opts.limit, opts.offset);
    // Admin list view needs customer + subservice labels; join so mapPlanRow can
    // surface them alongside the pure schedule fields.
    const res = await db.query(
      `SELECT p.*, u.name AS customer_name, u.phone AS customer_phone, ss.subservice_name
       FROM booking.recurring_plans p
       LEFT JOIN auth.users u ON u.id = p.user_id
       LEFT JOIN catalog.subservices ss ON ss.id = p.subservice_id
       ${where}
       ORDER BY p.created_at DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    return res.rows;
  },

  async countAll(opts: { status?: string }, executor?: Queryable): Promise<number> {
    const db = dbOr(executor);
    const res = opts.status
      ? await db.query(`SELECT COUNT(*)::int AS c FROM booking.recurring_plans WHERE status = $1`, [opts.status])
      : await db.query(`SELECT COUNT(*)::int AS c FROM booking.recurring_plans`);
    return Number(res.rows[0]?.c || 0);
  },

  /** Explicit status transition (pause/resume/cancel). Never touches created bookings. */
  async setStatus(id: string, status: 'paused' | 'active' | 'cancelled', executor?: Queryable): Promise<any> {
    const db = dbOr(executor);
    // active is the resumed form; the CHECK allows 'active'.
    const res = await db.query(
      `UPDATE booking.recurring_plans
       SET status = $2, updated_at = NOW()
       WHERE id = public.try_uuid($1)
         AND status <> $2
       RETURNING *`,
      [String(id), status]
    );
    return res.rows[0] || null;
  },

  async listRuns(planId: string, limit: number, executor?: Queryable): Promise<any[]> {
    const db = dbOr(executor);
    const res = await db.query(
      `SELECT * FROM booking.recurring_runs
       WHERE plan_id = public.try_uuid($1)
       ORDER BY scheduled_for DESC
       LIMIT $2`,
      [String(planId), limit]
    );
    return res.rows;
  },

  /** Active plans whose next_run_at has come due (used by the worker's registration pass). */
  async getDuePlans(now: Date, executor?: Queryable): Promise<any[]> {
    const db = dbOr(executor);
    const res = await db.query(
      `SELECT * FROM booking.recurring_plans
       WHERE status = 'active'
         AND next_run_at IS NOT NULL
         AND next_run_at <= $1
       ORDER BY next_run_at ASC
       LIMIT 500`,
      [now]
    );
    return res.rows;
  },
};

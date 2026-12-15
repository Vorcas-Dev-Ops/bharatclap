/**
 * recurrence.ts — pure, timezone-aware occurrence math for recurring plans.
 *
 * No third-party dependency: wall-clock <-> UTC conversion is done with the
 * Intl API. All instants are returned as JS `Date` (UTC internally); the plan's
 * stored `timezone` governs which local calendar day / time an occurrence falls
 * on, so DST transitions and Asia/Kolkata's fixed +05:30 are both handled by
 * the same code path.
 *
 * Recurrence contract (mirrors migrations/059_recurring_plans.sql):
 *   daily   -> every calendar day
 *   weekly  -> days whose weekday is in `days_of_week` (0=Sun..6=Sat)
 *   monthly -> the single `day_of_month`; a month that has no such day
 *              (31st in April, 30/31 in Feb) is SKIPPED, never rolled forward.
 */

// ponytail: the frequency vocabulary is shared with the API contract (the
// zod schema, the repository and the controller all read the same list).
import type { RecurringFrequency } from '@bharatclap/shared';

export type { RecurringFrequency };

export interface RecurrencePlanFields {
  frequency: RecurringFrequency;
  days_of_week?: number[] | null;
  day_of_month?: number | null;
  /** 'HH:MM' or 'HH:MM:SS' (local to `timezone`). */
  time_of_day: string;
  timezone: string;
  /** 'YYYY-MM-DD' local date the plan becomes eligible. */
  start_date: string;
  /** 'YYYY-MM-DD' inclusive last eligible date, or null for open-ended. */
  end_date?: string | null;
  total_occurrences?: number | null;
  occurrences_done?: number;
}

const WEEKDAY_INDEX: Record<string, number> = {
  Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
};

/** Offset (ms, wall-as-UTC minus true-UTC) of `tz` at the instant `epochMs`. */
const tzOffsetMs = (tz: string, epochMs: number): number => {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const parts: Record<string, string> = {};
  for (const p of dtf.formatToParts(new Date(epochMs))) {
    if (p.type !== 'literal') parts[p.type] = p.value;
  }
  let hour = parseInt(parts.hour, 10);
  if (hour === 24) hour = 0; // Intl occasionally renders midnight as 24
  const asUTC = Date.UTC(+parts.year, +parts.month - 1, +parts.day, hour, +parts.minute, +parts.second);
  return asUTC - epochMs;
};

/** Convert a wall-clock date-time in `tz` to a UTC instant (2-pass DST refine). */
export const zonedTimeToUtc = (tz: string, y: number, mo: number, d: number, hh: number, mi: number): Date => {
  const wall = Date.UTC(y, mo - 1, d, hh, mi, 0);
  // Solve t such that t + offset(t) === wall. Recomputing from the constant
  // `wall` each pass (instead of mutating t) avoids double-subtracting the
  // offset for fixed-offset zones like Asia/Kolkata, while a second pass still
  // converges across a DST boundary.
  let ts = wall;
  ts = wall - tzOffsetMs(tz, ts);
  ts = wall - tzOffsetMs(tz, ts);
  return new Date(ts);
};

/** Calendar parts (year, month 1-12, day, weekday 0-6) of a UTC instant in `tz`. */
const zonedParts = (tz: string, when: Date): { y: number; mo: number; d: number; wd: number } => {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hour12: false, weekday: 'short',
    year: 'numeric', month: '2-digit', day: '2-digit',
  });
  const parts: Record<string, string> = {};
  for (const p of dtf.formatToParts(when)) {
    if (p.type !== 'literal') parts[p.type] = p.value;
  }
  return {
    y: +parts.year, mo: +parts.month, d: +parts.day,
    wd: WEEKDAY_INDEX[parts.weekday] ?? 0,
  };
};

const parseTime = (timeOfDay: string): { hh: number; mi: number } => {
  const m = String(timeOfDay || '00:00').match(/(\d{1,2}):(\d{2})/);
  return m ? { hh: +m[1], mi: +m[2] } : { hh: 0, mi: 0 };
};

const parseDate = (dateStr: string): { y: number; mo: number; d: number } => {
  const m = String(dateStr).match(/(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return { y: 1970, mo: 1, d: 1 };
  return { y: +m[1], mo: +m[2], d: +m[3] };
};

const matchesDay = (plan: RecurrencePlanFields, y: number, mo: number, d: number, wd: number): boolean => {
  if (plan.frequency === 'daily') return true;
  if (plan.frequency === 'weekly') return Array.isArray(plan.days_of_week) && plan.days_of_week.includes(wd);
  if (plan.frequency === 'monthly') {
    // Only fire on months where the day-of-month actually exists — since we
    // iterate real calendar days this is naturally true, and months without the
    // day contribute nothing (SKIPPED, never rolled forward).
    return plan.day_of_month != null && d === plan.day_of_month;
  }
  return false;
};

const pastEndDate = (plan: RecurrencePlanFields, y: number, mo: number, d: number): boolean => {
  if (!plan.end_date) return false;
  const e = parseDate(plan.end_date);
  return y > e.y || (y === e.y && mo > e.mo) || (y === e.y && mo === e.mo && d > e.d);
};

const beforeStartDate = (plan: RecurrencePlanFields, y: number, mo: number, d: number): boolean => {
  const s = parseDate(plan.start_date);
  return y < s.y || (y === s.y && mo < s.mo) || (y === s.y && mo === s.mo && d < s.d);
};

/**
 * First occurrence instant strictly greater than `after`, or null when the plan
 * has no further occurrences (past end_date or exhausted total_occurrences is
 * the caller's responsibility to also check via planComplete; this only walks
 * the calendar forward bounded by a safety horizon).
 */
export const computeNextRun = (plan: RecurrencePlanFields, after: Date): Date | null => {
  const { hh, mi } = parseTime(plan.time_of_day);
  const tz = plan.timezone || 'Asia/Kolkata';
  // Start scanning on the calendar day of `after` (in tz); a same-day time that
  // is already past is skipped by the `instant > after` check.
  let cursor = new Date(after.getTime());
  // Safety horizon: ~5 years of days prevents an infinite loop on an unsatisfiable
  // monthly rule (e.g. day 31 combined with an early end_date).
  const maxSteps = 366 * 5;

  for (let i = 0; i < maxSteps; i++) {
    const p = zonedParts(tz, cursor);
    if (!beforeStartDate(plan, p.y, p.mo, p.d) && !pastEndDate(plan, p.y, p.mo, p.d)
        && matchesDay(plan, p.y, p.mo, p.d, p.wd)) {
      const instant = zonedTimeToUtc(tz, p.y, p.mo, p.d, hh, mi);
      if (instant.getTime() > after.getTime()) return instant;
    }
    // Advance to the same wall-clock time on the next calendar day.
    cursor = zonedTimeToUtc(tz, p.y, p.mo, p.d + 1, 12, 0);
  }
  return null;
};

/** The first eligible occurrence on/after the plan's start_date. */
export const firstRun = (plan: RecurrencePlanFields): Date | null => {
  const s = parseDate(plan.start_date);
  const tz = plan.timezone || 'Asia/Kolkata';
  const dayBefore = zonedTimeToUtc(tz, s.y, s.mo, s.d, 0, 0);
  return computeNextRun(plan, new Date(dayBefore.getTime() - 1));
};

/**
 * Whether the plan has produced all its occurrences (count exhausted) or can no
 * longer produce one (past end_date). `afterRunDate` is the occurrence just
 * fulfilled. `total_occurrences`/`occurrences_done` are the plan's counters.
 */
export const planExhausted = (
  plan: RecurrencePlanFields,
  lastFulfilled: Date
): boolean => {
  if (plan.total_occurrences != null && (plan.occurrences_done || 0) >= plan.total_occurrences) return true;
  if (plan.end_date) {
    const e = parseDate(plan.end_date);
    const tz = plan.timezone || 'Asia/Kolkata';
    // A last occurrence strictly after the end-of-day(end_date) horizon means
    // there is nothing left inside the window.
    const endHorizon = zonedTimeToUtc(tz, e.y, e.mo, e.d, 23, 59);
    if (lastFulfilled.getTime() > endHorizon.getTime()) return true;
  }
  return false;
};

/** Preview the next `count` occurrences (for the plan-validation endpoint). */
export const previewOccurrences = (plan: RecurrencePlanFields, from: Date, count: number): Date[] => {
  const out: Date[] = [];
  let cur = computeNextRun(plan, from);
  let guard = 0;
  while (cur && out.length < count && guard < count + 50) {
    if (plan.total_occurrences != null && (plan.occurrences_done || 0) + out.length >= plan.total_occurrences) break;
    out.push(cur);
    cur = computeNextRun(plan, cur);
    guard++;
  }
  return out;
};

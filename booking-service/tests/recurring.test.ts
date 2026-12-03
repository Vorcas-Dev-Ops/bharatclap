/**
 * recurring.test.ts — pure recurrence math (no DB, no HTTP).
 *
 * Locks the contract documented in `utils/recurrence.ts` and the migration
 * 059 header:
 *   daily -> every calendar day
 *   weekly -> only weekdays present in days_of_week
 *   monthly -> the single day_of_month; a month that does not contain that
 *              day is SKIPPED, never rolled forward to 1 or last-day.
 *   end_date and total_occurrences both act as hard stops.
 *   The plan's stored `timezone` governs the wall-clock interpretation.
 */

import {
  computeNextRun,
  firstRun,
  planExhausted,
  previewOccurrences,
  RecurrencePlanFields,
} from '../src/utils/recurrence';

const IST = 'Asia/Kolkata';

const mk = (over: Partial<RecurrencePlanFields>): RecurrencePlanFields => ({
  frequency: 'daily',
  time_of_day: '09:00',
  timezone: IST,
  start_date: '2026-01-01',
  ...over,
});

describe('recurrence.computeNextRun', () => {
  it('daily yields the next calendar day at the same wall-clock time', () => {
    const plan = mk({ frequency: 'daily', time_of_day: '09:00', start_date: '2026-01-01' });
    // `after` is Jan 5 10:00 IST -> next eligible is Jan 6 09:00 IST.
    const after = new Date(Date.UTC(2026, 0, 5, 4, 30)); // 10:00 IST = 04:30 UTC
    const n = computeNextRun(plan, after);
    expect(n).not.toBeNull();
    // 09:00 IST == 03:30 UTC.
    expect(n!.toISOString()).toBe('2026-01-06T03:30:00.000Z');
  });

  it('weekly honours the days_of_week set (Tue=2, Fri=5)', () => {
    const plan = mk({
      frequency: 'weekly',
      days_of_week: [2, 5],
      time_of_day: '08:30',
      start_date: '2026-01-01',
    });
    // From Thu 2026-01-08 the next hit is Fri 09. Then Tue 13.
    const from = new Date(Date.UTC(2026, 0, 8, 3, 0)); // 08:30 IST
    const first = computeNextRun(plan, from);
    expect(first!.toISOString()).toBe('2026-01-09T03:00:00.000Z');
    const second = computeNextRun(plan, first!);
    expect(second!.toISOString()).toBe('2026-01-13T03:00:00.000Z');
  });

  it('monthly on day 31 SKIPS Feb/Apr/Jun/Sep/Nov and does not roll forward', () => {
    const plan = mk({ frequency: 'monthly', day_of_month: 31, start_date: '2026-01-31', time_of_day: '10:00' });
    // Jan 31 is start; Feb has no 31 -> next should be Mar 31 (not Feb 28).
    const after = new Date(Date.UTC(2026, 0, 31, 4, 30)); // 10:00 IST Jan 31
    const next = computeNextRun(plan, after);
    expect(next!.toISOString()).toBe('2026-03-31T04:30:00.000Z');
  });

  it('monthly on day 30 SKIPS February entirely (non-leap 2026)', () => {
    const plan = mk({ frequency: 'monthly', day_of_month: 30, start_date: '2026-01-30', time_of_day: '07:00' });
    const after = new Date(Date.UTC(2026, 0, 30, 1, 30)); // 07:00 IST Jan 30
    const next = computeNextRun(plan, after);
    // Should jump from Jan 30 to Mar 30 (Feb has no day 30 in a non-leap year).
    expect(next!.toISOString()).toBe('2026-03-30T01:30:00.000Z');
  });

  it('honours end_date as an inclusive horizon', () => {
    const plan = mk({
      frequency: 'daily',
      start_date: '2026-01-01',
      end_date: '2026-01-05',
      time_of_day: '09:00',
    });
    const from = new Date(Date.UTC(2026, 0, 4, 20, 0)); // 01:30 IST Jan 5 = still Jan 4 late in UTC
    // 20:00 UTC Jan 4 == 01:30 IST Jan 5, so the next eligible is Jan 5 09:00 IST.
    const n = computeNextRun(plan, from);
    expect(n!.toISOString()).toBe('2026-01-05T03:30:00.000Z');
    const after = computeNextRun(plan, n!);
    expect(after).toBeNull();
  });

  it('respects a non-IST timezone (America/New_York 09:00 EDT = 13:00 UTC)', () => {
    const plan = mk({
      frequency: 'daily',
      timezone: 'America/New_York',
      time_of_day: '09:00',
      start_date: '2026-03-10',
    });
    const from = new Date(Date.UTC(2026, 2, 10, 14, 0)); // 09:00 EDT (post-DST) on Mar 10
    const next = computeNextRun(plan, from);
    // Next day's 09:00 EDT (still EDT after Mar 8 2026 US DST spring-forward).
    expect(next!.toISOString()).toBe('2026-03-11T13:00:00.000Z');
  });
});

describe('recurrence.firstRun and previewOccurrences', () => {
  it('firstRun returns the first occurrence at or after start_date', () => {
    const plan = mk({ frequency: 'daily', start_date: '2026-04-01', time_of_day: '12:00' });
    const n = firstRun(plan);
    expect(n!.toISOString()).toBe('2026-04-01T06:30:00.000Z'); // 12:00 IST = 06:30 UTC
  });

  it('previewOccurrences yields `count` consecutive instants on the schedule', () => {
    const plan = mk({ frequency: 'daily', start_date: '2026-04-01', time_of_day: '12:00' });
    const list = previewOccurrences(plan, new Date(Date.UTC(2026, 3, 1, 0, 0)), 3);
    expect(list.map((d) => d.toISOString())).toEqual([
      '2026-04-01T06:30:00.000Z',
      '2026-04-02T06:30:00.000Z',
      '2026-04-03T06:30:00.000Z',
    ]);
  });

  it('previewOccurrences stops at total_occurrences', () => {
    const plan = mk({
      frequency: 'daily',
      start_date: '2026-04-01',
      time_of_day: '12:00',
      total_occurrences: 2,
      occurrences_done: 0,
    });
    const list = previewOccurrences(plan, new Date(Date.UTC(2026, 3, 1, 0, 0)), 5);
    expect(list).toHaveLength(2);
  });
});

describe('recurrence.planExhausted', () => {
  it('reports exhausted when occurrences_done reaches total_occurrences', () => {
    const plan = mk({ total_occurrences: 3, occurrences_done: 3 });
    expect(planExhausted(plan, new Date(Date.UTC(2026, 3, 3, 6, 30)))).toBe(true);
  });

  it('reports exhausted when lastFulfilled is beyond the end-of-day horizon', () => {
    const plan = mk({ end_date: '2026-04-10' });
    // 2026-04-10 23:59 IST == 2026-04-10 18:29 UTC.
    expect(planExhausted(plan, new Date(Date.UTC(2026, 3, 10, 20, 0)))).toBe(true);  // Apr 11 01:30 IST -> past horizon
    expect(planExhausted(plan, new Date(Date.UTC(2026, 3, 10, 12, 0)))).toBe(false); // Apr 10 17:30 IST -> still inside
  });
});

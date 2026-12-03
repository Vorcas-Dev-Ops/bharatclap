/**
 * financeDateRange — the SINGLE server-side date/range/timezone helper used by
 * every Finance & Revenue endpoint (plan Step 3).
 *
 * It resolves a preset (or a custom range) into absolute UTC ISO bounds on an
 * IST business-day basis. Each downstream METRIC still applies its OWN event
 * column inside its owning service (Correction D); this helper only defines
 * the [from, to) window and the timezone bucket, so "which period" is answered
 * identically everywhere while "which timestamp" is owned per metric.
 *
 * IST is UTC+05:30 with no DST, so a fixed offset is exact — no wall-clock or
 * library drift. Custom ranges are interpreted as calendar days in `tz`.
 */

export type FinancePreset =
  | 'today'
  | 'yesterday'
  | 'week'
  | 'month'
  | 'prev_month'
  | 'fy'
  | 'custom';

export interface ResolvedRange {
  from: string; // inclusive, UTC ISO
  to: string; // exclusive, UTC ISO
  tz: string;
  preset: FinancePreset;
}

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000; // UTC+05:30

// Shift an absolute instant into "IST wall-clock parts".
function istParts(instant: Date) {
  const shifted = new Date(instant.getTime() + IST_OFFSET_MS);
  return {
    y: shifted.getUTCFullYear(),
    m: shifted.getUTCMonth(), // 0-based
    d: shifted.getUTCDate(),
  };
}

// Build an absolute UTC instant from IST wall-clock Y/M/D + hour (0-based month).
function istToUtc(y: number, m: number, d: number, hhmmssMs = 0): Date {
  return new Date(Date.UTC(y, m, d) - hhmmssMs);
}

// Start of an IST calendar day, as an absolute UTC instant.
function istDayStart(y: number, m: number, d: number): Date {
  return istToUtc(y, m, d, IST_OFFSET_MS);
}

// End (exclusive) of an IST calendar day == start of next day.
function istDayEnd(y: number, m: number, d: number): Date {
  const nxt = new Date(Date.UTC(y, m, d));
  nxt.setUTCDate(nxt.getUTCDate() + 1);
  return new Date(nxt.getTime() - IST_OFFSET_MS);
}

// Parse "YYYY-MM-DD" (a calendar date in tz) into [startInclusive, endExclusive).
function customDayBounds(dateStr: string, asEnd: boolean): Date {
  const [ys, ms, ds] = dateStr.split('-').map((n) => parseInt(n, 10));
  if (!asEnd) return istDayStart(ys, ms - 1, ds);
  // `to` is inclusive of that day ⇒ exclusive end is the next day's start.
  return istDayEnd(ys, ms - 1, ds);
}

/**
 * @param now      reference instant (defaults to server clock) — injectable so
 *                 boundaries can be unit-tested deterministically.
 * @param preset   one of FinancePreset (defaults to 'month').
 * @param from     custom start (YYYY-MM-DD), required when preset==='custom'.
 * @param to       custom end (YYYY-MM-DD, inclusive), required for 'custom'.
 * @param tz       IANA label echoed to services for month bucketing.
 */
export function resolveFinanceDateRange(
  query: { preset?: string; from?: string; to?: string; tz?: string },
  now: Date = new Date()
): ResolvedRange {
  const tz = (query.tz || 'Asia/Kolkata').trim() || 'Asia/Kolkata';
  const rawPreset = (query.preset || 'month').toLowerCase() as FinancePreset;
  const { y, m, d } = istParts(now);
  let preset = rawPreset;
  let from: Date;
  let to: Date;

  switch (preset) {
    case 'today':
      from = istDayStart(y, m, d);
      to = istDayEnd(y, m, d);
      break;
    case 'yesterday': {
      const yd = new Date(Date.UTC(y, m, d));
      yd.setUTCDate(yd.getUTCDate() - 1);
      from = istDayStart(yd.getUTCFullYear(), yd.getUTCMonth(), yd.getUTCDate());
      to = istDayEnd(yd.getUTCFullYear(), yd.getUTCMonth(), yd.getUTCDate());
      break;
    }
    case 'week': {
      // IST week starts Monday.
      const todayUtc = new Date(Date.UTC(y, m, d));
      const dow = (todayUtc.getUTCDay() + 6) % 7; // Mon=0..Sun=6
      const mon = new Date(todayUtc.getTime());
      mon.setUTCDate(mon.getUTCDate() - dow);
      from = istDayStart(mon.getUTCFullYear(), mon.getUTCMonth(), mon.getUTCDate());
      const sun = new Date(mon.getTime());
      sun.setUTCDate(sun.getUTCDate() + 7);
      to = istDayStart(sun.getUTCFullYear(), sun.getUTCMonth(), sun.getUTCDate());
      break;
    }
    case 'month':
      from = istDayStart(y, m, 1);
      to = istDayEnd(y, m, new Date(Date.UTC(y, m + 1, 0)).getUTCDate()); // last day of month
      break;
    case 'prev_month': {
      const pm = m === 0 ? 11 : m - 1;
      const py = m === 0 ? y - 1 : y;
      from = istDayStart(py, pm, 1);
      to = istDayEnd(py, pm, new Date(Date.UTC(py, pm + 1, 0)).getUTCDate());
      break;
    }
    case 'fy': {
      // Indian financial year: 1 Apr → 31 Mar.
      const fyStartYear = m >= 3 ? y : y - 1; // months 0-based: Apr = 3
      from = istDayStart(fyStartYear, 3, 1);
      to = istDayEnd(fyStartYear + 1, 2, new Date(Date.UTC(fyStartYear + 1, 3, 0)).getUTCDate());
      break;
    }
    case 'custom':
    default:
      if (query.from && query.to) {
        from = customDayBounds(String(query.from), false);
        to = customDayBounds(String(query.to), true);
        preset = 'custom';
      } else {
        // Fall back to current month when a custom range is incomplete.
        from = istDayStart(y, m, 1);
        to = istDayEnd(y, m, new Date(Date.UTC(y, m + 1, 0)).getUTCDate());
        preset = 'month';
      }
      break;
  }

  return { from: from.toISOString(), to: to.toISOString(), tz, preset };
}

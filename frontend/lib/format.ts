/**
 * The Intl option objects the frontend renders dates, times and amounts with.
 *
 * ponytail: every screen used to spell its own copy of the same option
 * object — the "05 Dec 2026" shape was written with single quotes in one file
 * and double quotes in the next, and the "day + month + time" shape was
 * written slightly differently in four different places. A format change then
 * had to be made in dozens of files, and the copies drifted.
 *
 * The objects live here once now. Each one is byte-for-byte the literal the
 * call sites used before, so the rendered output is unchanged: the shared
 * constant IS the old inline literal, not a redesign of it.
 *
 * The LOCALE stays at the call site on purpose. The same shape is rendered in
 * 'en-IN' in most places and in 'en-GB' in a few, and those are different
 * products of the same format, not a duplication.
 */

/* ── Dates ─────────────────────────────────────────────────────────────── */

/** "05 Dec 2026" */
export const DATE_SHORT: Intl.DateTimeFormatOptions = {
  day: '2-digit',
  month: 'short',
  year: 'numeric',
};

/** "5 Dec 2026" */
export const DATE_MEDIUM: Intl.DateTimeFormatOptions = {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
};

/** "05 Dec" */
export const DATE_DAY_MONTH_SHORT: Intl.DateTimeFormatOptions = {
  day: '2-digit',
  month: 'short',
};

/** "5 Dec" */
export const DATE_DAY_MONTH: Intl.DateTimeFormatOptions = {
  day: 'numeric',
  month: 'short',
};

/** "05 December 2026" */
export const DATE_LONG_MONTH: Intl.DateTimeFormatOptions = {
  day: '2-digit',
  month: 'long',
  year: 'numeric',
};

/** "Friday, 5 December" */
export const DATE_WEEKDAY_LONG: Intl.DateTimeFormatOptions = {
  day: 'numeric',
  month: 'long',
  weekday: 'long',
};

/** "Fri, 05 Dec 2026" */
export const DATE_WEEKDAY_SHORT: Intl.DateTimeFormatOptions = {
  day: '2-digit',
  month: 'short',
  weekday: 'short',
  year: 'numeric',
};

/** "Fri, 5 Dec" */
export const DATE_WEEKDAY: Intl.DateTimeFormatOptions = {
  day: 'numeric',
  month: 'short',
  weekday: 'short',
};

/** "Fri, 5 Dec 2026" */
export const DATE_WEEKDAY_MEDIUM: Intl.DateTimeFormatOptions = {
  day: 'numeric',
  month: 'short',
  weekday: 'short',
  year: 'numeric',
};

/** "Dec 2026" */
export const MONTH_YEAR: Intl.DateTimeFormatOptions = {
  month: 'short',
  year: 'numeric',
};

/** "Dec Fri" */
export const MONTH_WEEKDAY: Intl.DateTimeFormatOptions = {
  month: 'short',
  weekday: 'short',
};

/* ── Times ─────────────────────────────────────────────────────────────── */

/** "14:05" */
export const TIME_SHORT: Intl.DateTimeFormatOptions = {
  hour: '2-digit',
  minute: '2-digit',
};

/** "14:05:09" */
export const TIME_WITH_SECONDS: Intl.DateTimeFormatOptions = {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
};

/* ── Date + time ───────────────────────────────────────────────────────── */

/** "05 Dec 2026, 14:05" */
export const DATETIME_SHORT: Intl.DateTimeFormatOptions = {
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
};

/** "05 Dec 2026, 02:05 PM" */
export const DATETIME_SHORT_12H: Intl.DateTimeFormatOptions = {
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: true,
};

/** "05 Dec 2026, 14:05:09" */
export const DATETIME_FULL: Intl.DateTimeFormatOptions = {
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
};

/** "05 Dec, 14:05:09" (24-hour clock) */
export const DATETIME_SECONDS_24H: Intl.DateTimeFormatOptions = {
  day: '2-digit',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
};

/** "05 Dec, 14:05" */
export const DATETIME_DAY_MONTH: Intl.DateTimeFormatOptions = {
  day: '2-digit',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
};

/** "5 Dec, 14:05" */
export const DATETIME_DAY_MONTH_TIME: Intl.DateTimeFormatOptions = {
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
};

/* ── Numbers ───────────────────────────────────────────────────────────── */

/** "1,234.50" — an amount that always shows its paise. */
export const NUMBER_MONEY: Intl.NumberFormatOptions = {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
};

/** "1,235" — a count, rounded to a whole number. */
export const NUMBER_WHOLE: Intl.NumberFormatOptions = {
  maximumFractionDigits: 0,
};

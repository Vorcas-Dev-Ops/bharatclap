/**
 * The label vocabularies the charts, calendars and heatmaps render from.
 *
 * These are DISPLAY strings, not domain values: the backend emits them on
 * chart axes and the frontend mirrors them for the charts it draws itself.
 * One copy per side means a label change lands in one place on each side,
 * and the mirror check (shared + frontend label tests) fails when the two
 * drift apart.
 *
 * The weekday lists come in TWO orders ON PURPOSE:
 *
 *   - `WEEKDAY_LABELS_MON_FIRST` — chart axes. `getUTCDay()` is 0=Sunday, so
 *     the axis is rotated to start on Monday.
 *   - `WEEKDAY_LABELS_SUN_FIRST` — calendar grids and `days_of_week` indices,
 *     which are 0=Sunday by definition.
 *
 * Merging them into a single list would silently shift every axis by one
 * column, so the two orders stay separate.
 */
export const MONTH_LABELS = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
] as const;

/** Chart axes: Monday first. */
export const WEEKDAY_LABELS_MON_FIRST = [
  'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun',
] as const;

/** Calendar grids and `days_of_week` indices: Sunday first. */
export const WEEKDAY_LABELS_SUN_FIRST = [
  'Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat',
] as const;

/**
 * The peak-demand hour buckets.
 *
 * `PEAK_HOUR_SLOTS` is the matching list of the hour each bucket starts at,
 * in the same order — index 0 of one is index 0 of the other.
 */
export const PEAK_HOUR_LABELS = ['9am', '11am', '1pm', '3pm', '5pm', '7pm', '9pm'] as const;
export const PEAK_HOUR_SLOTS = [9, 11, 13, 15, 17, 19, 21] as const;

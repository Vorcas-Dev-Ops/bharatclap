/**
 * The frontend's label and preset vocabularies.
 *
 * The first section MIRRORS `@bharatclap/shared`: the canonical lists live
 * there and this file repeats them, because the frontend cannot import that
 * package (it is a CommonJS library with express/pg dependencies and the
 * Next.js edge middleware must not pull them into the edge bundle).
 *
 * The mirror is CHECKED, not trusted: `lib/labels.test.mjs` reads the same
 * shared fixture the backend suite asserts the lists against, and fails when
 * the two sides drift.
 *
 * The second section is frontend-only: admin filter presets that no backend
 * contract defines. They live here so the two admin screens that offer them
 * cannot disagree about what a period is.
 */

// ─── Mirrored from @bharatclap/shared ───────────────────────────────────────

/** The abbreviated month names, in calendar order. */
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

/** The peak-demand hour buckets. */
export const PEAK_HOUR_LABELS = ['9am', '11am', '1pm', '3pm', '5pm', '7pm', '9pm'] as const;

/** The address types `auth.addresses.address_type` is constrained to. */
export const ADDRESS_TYPES = ['Home', 'Work', 'Other'] as const;
export type AddressType = (typeof ADDRESS_TYPES)[number];

/** The recurring-plan frequencies. */
export const RECURRING_FREQUENCIES = ['daily', 'weekly', 'monthly'] as const;
export type RecurringFrequency = (typeof RECURRING_FREQUENCIES)[number];

/** The recurring-plan lifecycle transitions (also the POST route suffixes). */
export const RECURRING_PLAN_ACTIONS = ['pause', 'resume', 'cancel'] as const;
export type RecurringPlanAction = (typeof RECURRING_PLAN_ACTIONS)[number];

/** The audiences a catalog item can be offered to. */
export const GENDER_APPLICABILITIES = ['men', 'women', 'unisex'] as const;
export type GenderApplicability = (typeof GENDER_APPLICABILITIES)[number];

/** The provider settlements that are still waiting to be paid out. */
export const SETTLEMENT_PENDING_STATUSES = ['pending_hold', 'ready_for_payout', 'processing'] as const;

/** The reasons an OTP can be issued. The auth service accepts exactly these. */
export const OTP_PURPOSES = [
  'LOGIN_REGISTRATION', 'PASSWORD_RESET', 'PHONE_CHANGE', 'ACCOUNT_DELETION',
] as const;
export type OtpPurpose = (typeof OTP_PURPOSES)[number];

/** Whose account a request is about. */
export const ACCOUNT_SUBJECT_TYPES = ['CUSTOMER', 'PROVIDER'] as const;
export type AccountSubjectType = (typeof ACCOUNT_SUBJECT_TYPES)[number];

/** The subject type an account gets when the request does not say. */
export const DEFAULT_ACCOUNT_SUBJECT_TYPE: AccountSubjectType = 'CUSTOMER';

// ─── Frontend-only presets ─────────────────────────────────────────────────

/** The admin date-range presets. */
export const ADMIN_DATE_RANGE_PRESETS = ['all', 'today', '7days', '30days', 'custom'] as const;
export type AdminDateRangePreset = (typeof ADMIN_DATE_RANGE_PRESETS)[number];

/** The admin date-range presets, with the button labels that go with them. */
export const ADMIN_DATE_RANGE_PRESET_OPTIONS: ReadonlyArray<{ id: AdminDateRangePreset; label: string }> = [
  { id: 'all', label: 'All Time' },
  { id: 'today', label: 'Today' },
  { id: '7days', label: '7 Days' },
  { id: '30days', label: '30 Days' },
  { id: 'custom', label: 'Custom Range' },
];

/** The app audiences the notification console can filter by. */
export const NOTIFICATION_APP_FILTERS = ['all', 'customer', 'partner'] as const;
export type NotificationAppFilter = (typeof NOTIFICATION_APP_FILTERS)[number];

/** The OTP purposes, with the labels the admin OTP audit console shows. */
export const OTP_PURPOSE_OPTIONS: ReadonlyArray<{ value: OtpPurpose; label: string }> = [
  { value: 'LOGIN_REGISTRATION', label: 'Login / Registration' },
  { value: 'PASSWORD_RESET', label: 'Password Reset' },
  { value: 'PHONE_CHANGE', label: 'Phone Change' },
  { value: 'ACCOUNT_DELETION', label: 'Account Deletion' },
];

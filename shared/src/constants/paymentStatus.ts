import { sqlStringList } from '../utils/sqlList';

/**
 * Canonical `payment.payments.payment_status` vocabulary.
 *
 * The column is CHECK-constrained to exactly these seven values, so this list
 * mirrors the schema rather than expressing a policy. Booking-side SQL
 * fragments that ask "is there still an open gateway attempt?" used to spell
 * the subset out again in five places.
 */

/** Every status a payment row may hold. */
export const PAYMENT_STATUSES = [
  'Created',
  'Attempted',
  'Authorized',
  'Captured',
  'Failed',
  'Refunded',
  'Partially_Refunded',
] as const;

export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

/**
 * A gateway attempt is still open: created, submitted, or authorized but not
 * yet captured. A booking with one of these still owes money.
 */
export const OPEN_PAYMENT_STATUSES = ['Created', 'Attempted', 'Authorized'] as const;

/** Attempts that exist but have not been submitted to the gateway yet. */
export const PENDING_PAYMENT_STATUSES = ['Created', 'Attempted'] as const;

/**
 * The attempt reached a resolved outcome: captured, failed, or reversed.
 *
 * 'Cancelled' is not in the column's CHECK constraint, but legacy rows carry
 * it and the success-rate ratio counts it as a resolved attempt.
 */
export const RESOLVED_PAYMENT_STATUSES = ['Captured', 'Failed', 'Refunded', 'Cancelled'] as const;

/** Render a list of statuses as a SQL `IN (...)` literal. */
export const sqlPaymentStatusList = (statuses: readonly string[]): string =>
  sqlStringList(statuses);
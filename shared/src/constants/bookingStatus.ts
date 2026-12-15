/**
 * Canonical booking status vocabulary.
 *
 * `booking.bookings.status` is a free-form column that every service filters
 * on. The subsets below are the ones more than one place needed, so they are
 * stated once instead of being retyped per query.
 */

/**
 * Bookings that are over and produced no service: a void booking must not
 * contribute to recognized revenue or to report totals.
 */
export const VOID_BOOKING_STATUSES = ['cancelled', 'expired', 'rejected'] as const;

/** Bookings that reached the end of the service successfully. */
export const COMPLETED_BOOKING_STATUSES = ['completed', 'service_completed'] as const;

/**
 * Bookings that never got a partner.
 *
 * The cancellation rules and the re-booking sweep both key off this same
 * boundary: while no partner is assigned the customer walks away free, and a
 * new booking for the same subservice supersedes the old one.
 */
export const PRE_ASSIGNMENT_BOOKING_STATUSES = [
  'pending', 'provider_searching', 'unassigned_timeout', 'no_availability',
] as const;

/**
 * Statuses a customer may reschedule from: the partner may be found, but the
 * service has not started. Both the naive lifecycle gate and the amendment
 * engine's own gate read this, and they had each typed their own copy.
 */
export const RESCHEDULE_ELIGIBLE_BOOKING_STATUSES = [
  'pending', 'provider_searching', 'accepted',
] as const;

/** True while the booking is still waiting for a partner. */
export const isPreAssignmentStatus = (status?: string | null): boolean =>
  !!status && (PRE_ASSIGNMENT_BOOKING_STATUSES as readonly string[]).includes(status);

/** True while the booking can still be moved to another slot. */
export const isRescheduleEligibleStatus = (status?: string | null): boolean =>
  !!status && (RESCHEDULE_ELIGIBLE_BOOKING_STATUSES as readonly string[]).includes(status);

/** True when the status is one of the void ones. */
export const isVoidBookingStatus = (status?: string | null): boolean =>
  !!status && (VOID_BOOKING_STATUSES as readonly string[]).includes(status);
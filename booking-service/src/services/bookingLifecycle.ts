/**
 * Booking lifecycle projection.
 *
 * The canonical row lives in `booking.bookings.status`, which has grown a long
 * tail of operational states (otp gates, travel, settlement). On top of that,
 * whether the partner's slot is still reserved only exists in
 * `booking.slot_holds`. Neither alone tells you where a booking sits in the
 * scheduled-booking funnel.
 *
 * `deriveLifecycleState` folds both facts into the vocabulary used by the
 * lifecycle diagram, so clients can render one honest state instead of
 * re-deriving it from three columns.
 *
 * PENDING ─┬─ no slot found ──────────────────→ NO_AVAILABILITY
 *          └─ provider slot reserved ─→ SLOT_HOLD ─┬─ online payment started ─→ PAYMENT_PENDING
 *                                                  │                            ├─ payment failed → PAYMENT_FAILED
 *                                                  │                            └─ payment verified → CONFIRMED
 *                                                  ├─ COD accepted ─────────────────────────→ CONFIRMED
 *                                                  └─ hold expired ─┬─ attempt made ─────────→ PAYMENT_FAILED
 *                                                                   └─ nothing paid ─────────→ EXPIRED
 *
 * Assignment is published before payment in this codebase, so a partner being
 * assigned does not end the hold wait: the state stays SLOT_HOLD until the
 * money side settles. ASSIGNED therefore marks a booking that has a partner
 * but no reserved slot to wait on (immediate service).
 */

export const BOOKING_LIFECYCLE_STATES = [
  'PENDING',
  'SLOT_HOLD',
  'PAYMENT_PENDING',
  'PAYMENT_FAILED',
  'CONFIRMED',
  'ASSIGNED',
  'EXPIRED',
  'NO_AVAILABILITY',
] as const;

export type BookingLifecycleState =
  | (typeof BOOKING_LIFECYCLE_STATES)[number]
  /** Service already started: the funnel is over, so the operational status wins. */
  | 'ON_THE_WAY'
  | 'ARRIVED'
  | 'REACHED'
  | 'OTP_VERIFIED'
  | 'IN_PROGRESS'
  | 'WAITING_START_OTP'
  | 'WAITING_END_OTP'
  | 'SERVICE_COMPLETED'
  | 'COMPLETED'
  | 'CANCELLED'
  | 'REJECTED'
  | 'CANCELLATION_REQUESTED'
  | 'REFUND_PROCESSING'
  | 'DELAYED';

export const BOOKING_LIFECYCLE_LABELS: Record<string, string> = {
  PENDING: 'Pending',
  SLOT_HOLD: 'Slot reserved',
  PAYMENT_PENDING: 'Payment in progress',
  PAYMENT_FAILED: 'Payment failed',
  CONFIRMED: 'Confirmed',
  ASSIGNED: 'Assigned',
  EXPIRED: 'Expired',
  NO_AVAILABILITY: 'No availability',
  ON_THE_WAY: 'On the way',
  ARRIVED: 'Arrived',
  REACHED: 'Reached',
  OTP_VERIFIED: 'OTP verified',
  IN_PROGRESS: 'In progress',
  WAITING_START_OTP: 'Waiting for start OTP',
  WAITING_END_OTP: 'Waiting for end OTP',
  SERVICE_COMPLETED: 'Service completed',
  COMPLETED: 'Completed',
  CANCELLED: 'Cancelled',
  REJECTED: 'Rejected',
  CANCELLATION_REQUESTED: 'Cancellation requested',
  REFUND_PROCESSING: 'Refund processing',
  DELAYED: 'Delayed',
};

/** No partner, or no partner slot, could be supplied for the request. */
const NO_AVAILABILITY_STATUSES = new Set([
  'no_availability',
  'unassigned_timeout',
  'high_demand_timeout',
]);

/** Once the job is in these, the booking funnel is decided and the operational status is the truth. */
const OPERATIONAL_STATUSES = new Set([
  'on_the_way',
  'arrived',
  'reached',
  'otp_verified',
  'in_progress',
  'waiting_start_otp',
  'waiting_end_otp',
  'service_completed',
  'completed',
  'cancelled',
  'rejected',
  'cancellation_requested',
  'refund_processing',
  'delayed',
]);

/** Cash-settled methods never need an online authorization window. */
const OFFLINE_SETTLED_METHODS = new Set(['cod', 'cash', 'provider_upi']);

const SETTLED_PAYMENT_STATUSES = new Set(['paid', 'completed']);

export interface LifecycleInput {
  status?: string | null;
  payment_status?: string | null;
  payment_method?: string | null;
  slot_hold?: { status?: string | null } | null;
  /** A payment attempt is open at the gateway (Created / Attempted / Authorized). */
  payment_attempt_open?: boolean | null;
}

export const deriveLifecycleState = (input: LifecycleInput): BookingLifecycleState => {
  const status = String(input.status || '').toLowerCase();
  const paymentStatus = String(input.payment_status || '').toLowerCase();
  const paymentMethod = String(input.payment_method || '').toLowerCase();
  const holdStatus = String(input.slot_hold?.status || '').toUpperCase();

  if (NO_AVAILABILITY_STATUSES.has(status)) return 'NO_AVAILABILITY';
  if (status === 'payment_failed') return 'PAYMENT_FAILED';
  if (status === 'expired') return 'EXPIRED';
  if (OPERATIONAL_STATUSES.has(status)) return status.toUpperCase() as BookingLifecycleState;

  // A live reservation is the strongest signal: the slot is committed to this
  // booking but the money side has not landed yet.
  if (holdStatus === 'HELD') {
    return input.payment_attempt_open ? 'PAYMENT_PENDING' : 'SLOT_HOLD';
  }

  const settled =
    SETTLED_PAYMENT_STATUSES.has(paymentStatus) || OFFLINE_SETTLED_METHODS.has(paymentMethod);

  if (holdStatus === 'BOOKED') return 'CONFIRMED';
  if (settled) return 'CONFIRMED';

  // Partner attached but nothing to reserve (immediate service, or the hold was
  // released on cancellation of the payment window).
  if (status === 'assigned' || status === 'provider_accepted') return 'ASSIGNED';
  if (status === 'accepted' || status === 'confirmed' || status === 'ready_confirmed') {
    return 'CONFIRMED';
  }

  return 'PENDING';
};

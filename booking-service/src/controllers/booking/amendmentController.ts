/**
 * amendmentController.ts — "Extend a Job" and "Request Additional Work".
 *
 * One state machine drives both, but they mutate DIFFERENT things:
 *   * extend_time      -> amends the live booking (duration + payable delta).
 *   * additional_work  -> spawns a linked CHILD booking; the parent is untouched.
 *
 * Every price change is request -> provider quote -> customer-approve ->
 * server-apply. The provider confirms availability and NEVER sets a number the
 * customer pays (the server computes it); the customer approves and the SERVER
 * applies it. No provider endpoint mutates a customer-side price, and no
 * customer can approve a quote on someone else's booking.
 *
 * Concurrency model:
 *   * amendment status changes are optimistic compare-and-swap (version);
 *   * the extend apply re-checks non-terminal booking status + booking.version
 *     and an interval overlap under a FOR UPDATE lock, in ONE transaction —
 *     a simultaneous completion yields 409, never a mid-completion write;
 *   * additional-work child creation is idempotent ('addwork:'+amendmentId), so
 *     a retried approval can never make a second child.
 */
import { Response } from 'express';
import axios from 'axios';
import { AuthRequest } from '../../middleware/authMiddleware';
import { getDb } from '../../config/db';
import { withTransaction } from '@bharatclap/shared';
import {
  BookingAmendmentRepository,
  canBeExtended,
  TERMINAL_STATUSES,
} from '../../repositories/bookingAmendmentRepository';
import { createBookingSet, BookingCreationError } from '../../services/bookingCreationService';
import { pricingEngine } from '../../services/pricingEngine';
import {
  getCatalogBatch,
  sendNotification,
  sendProviderNotification,
  createAmendmentCollectionLink,
} from '../../utils/internalApi';
import { lockProviderAdvisory } from '../../utils/providerLock';

const QUOTE_VALIDITY_MINUTES = Number(process.env.AMENDMENT_QUOTE_VALIDITY_MINUTES) || 60;
const EXTEND_MIN = 15;
const EXTEND_MAX = 240;
const PROVIDER_SERVICE_URL = process.env.PROVIDER_SERVICE_URL || 'http://127.0.0.1:5003';

/** Amendment statuses that still allow an action (i.e. not a terminal outcome). */
const OPEN_STATUSES = ['requested', 'quoted', 'customer_approved'];

const fail = (res: Response, status: number, message: string, error?: string): void => {
  res.status(status).json({ error: error || 'AMENDMENT_ERROR', message });
};

const isAdmin = (req: AuthRequest): boolean => req.user?.role === 'admin' || req.user?.role === 'super_admin';

const canonicalUserId = async (rawUserId: string): Promise<string | null> => {
  const res = await getDb().query(
    `SELECT id FROM auth.users WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 LIMIT 1`,
    [String(rawUserId)]
  );
  return res.rows[0]?.id ? String(res.rows[0].id) : null;
};

/** Customer must own the booking (admins pass for oversight). */
export const assertOwner = async (req: AuthRequest, bookingUserId: string, res: Response): Promise<boolean> => {
  if (isAdmin(req)) return true;
  const canonical = await canonicalUserId(req.user?._id as string);
  if (!canonical || String(bookingUserId) !== canonical) {
    fail(res, 403, 'Not the owner of this booking', 'NOT_OWNER');
    return false;
  }
  return true;
};

/** Provider must be the assigned partner for this booking (admins pass). */
export const assertAssignedProvider = async(
  req: AuthRequest, bookingProviderId: string | null, res: Response
): Promise<boolean> => {
  if (isAdmin(req)) return true;
  let providerUserId: string | null = null;
  try {
    const response = await axios.get(`${PROVIDER_SERVICE_URL}/api/providers/me`, {
      headers: { Authorization: req.headers.authorization },
    });
    providerUserId = String(response.data?.user_id?._id || response.data?.user_id || response.data?.id || '');
  } catch {
    fail(res, 500, 'Failed to authenticate provider', 'PROVIDER_AUTH_FAILED');
    return false;
  }
  if (!bookingProviderId) { fail(res, 409, 'No provider assigned to this booking', 'NO_PROVIDER'); return false; }
  // Resolve both sides to canonical auth.users ids for a robust comparison.
  const bookingProviderCanonical = await canonicalUserId(bookingProviderId);
  const callerCanonical = await canonicalUserId(providerUserId);
  if (!bookingProviderCanonical || bookingProviderCanonical !== callerCanonical) {
    fail(res, 403, 'Not the assigned provider for this booking', 'NOT_ASSIGNED_PROVIDER');
    return false;
  }
  return true;
};

/** Most recent open amendment of a kind for a booking, in an optional status. */
export const findOpenAmendment = async (
  bookingId: string, kind: 'extend_time' | 'additional_work' | 'scope_change' | 'reschedule', status?: string
) => {
  const statuses = status ? [status] : OPEN_STATUSES;
  const rows = await BookingAmendmentRepository.findPending(bookingId, [kind], statuses);
  return rows[0] || null;
};

export const isExpired = (amendment: any): boolean =>
  !!amendment.expires_at && new Date(amendment.expires_at).getTime() < Date.now();

export const shapeAmendment = (a: any) => ({
  id: String(a.id),
  booking_id: String(a.booking_id),
  kind: a.kind,
  status: a.status,
  extra_minutes: a.extra_minutes != null ? Number(a.extra_minutes) : null,
  subservice_id: a.subservice_id ? String(a.subservice_id) : null,
  quantity: a.quantity != null ? Number(a.quantity) : null,
  delta_amount: a.delta_amount != null ? Number(a.delta_amount) : null,
  previous_snapshot: a.previous_snapshot || null,
  proposed_snapshot: a.proposed_snapshot || null,
  requested_at: a.requested_at,
  quoted_at: a.quoted_at,
  expires_at: a.expires_at,
  customer_approved_at: a.customer_approved_at,
  applied_at: a.applied_at,
  child_booking_id: a.child_booking_id ? String(a.child_booking_id) : null,
  version: Number(a.version || 0),
});

// ─────────────────────────────────────────────────────────────────────────
// EXTEND A JOB
// ─────────────────────────────────────────────────────────────────────────

// @desc    Customer asks to extend an in-progress visit by extra minutes.
// @route   POST /api/bookings/:id/extend/request
export const requestExtend = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const booking = await BookingAmendmentRepository.getBooking(req.params.id);
    if (!booking) return fail(res, 404, 'Booking not found', 'NOT_FOUND');
    if (!(await assertOwner(req, booking.user_id, res))) return;

    if (!canBeExtended(booking.status)) {
      return fail(res, 422, 'A job can only be extended while it is in progress', 'NOT_EXTENDABLE');
    }
    if (!booking.planned_end_time) {
      return fail(res, 422, 'Booking has no scheduled end to extend from', 'NO_PLANNED_END');
    }
    const extraMinutes = Number(req.body.extra_minutes);
    if (!Number.isInteger(extraMinutes) || extraMinutes < EXTEND_MIN || extraMinutes > EXTEND_MAX) {
      return fail(res, 400, `extra_minutes must be an integer between ${EXTEND_MIN} and ${EXTEND_MAX}`, 'INVALID_EXTRA_MINUTES');
    }
    if (await findOpenAmendment(booking.id, 'extend_time')) {
      return fail(res, 409, 'An extension is already pending on this booking', 'EXTENSION_PENDING');
    }

    const amendment = await BookingAmendmentRepository.createAmendment({
      bookingId: booking.id,
      kind: 'extend_time',
      requestedBy: 'customer',
      extraMinutes,
      previousSnapshot: {
        estimated_duration: booking.estimated_duration,
        planned_end_time: booking.planned_end_time?.toISOString() || null,
        service_price: booking.service_price,
        payable_amount: booking.payable_amount,
      },
    });

    if (booking.provider_id) {
      sendProviderNotification(booking.provider_id, 'Customer requested more time',
        `The customer asked to extend booking ${booking.booking_id} by ${extraMinutes} minutes. Please confirm availability and send a quote.`,
        'booking_alert', { booking_id: booking.id, amendment_id: String(amendment.id) }).catch(() => {});
    }

    res.status(201).json({ message: 'Extension requested', amendment: shapeAmendment(amendment) });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

// @desc    Assigned provider confirms availability + server prices the delta.
// @route   POST /api/bookings/:id/extend/quote
export const quoteExtend = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const booking = await BookingAmendmentRepository.getBooking(req.params.id);
    if (!booking) return fail(res, 404, 'Booking not found', 'NOT_FOUND');
    if (!(await assertAssignedProvider(req, booking.provider_id, res))) return;

    const amendment = await findOpenAmendment(booking.id, 'extend_time', 'requested');
    if (!amendment) return fail(res, 404, 'No pending extension request to quote', 'NO_REQUEST');

    const extraMinutes = Number(amendment.extra_minutes);
    const from = new Date(booking.planned_end_time as Date);
    const to = new Date(from.getTime() + extraMinutes * 60000);
    const db = getDb();

    // Lock the provider's schedule for the extension window before quoting.
    // Advisory lock at provider scope (shared with assignProviderInternal and
    // approveExtend) so a concurrent dispatch that INSERTs a new booking row
    // for this provider cannot slip between the overlap check and the quote.
    const conflict = await withTransaction(db, async (client) => {
      if (!booking.provider_id) return false;
      await lockProviderAdvisory(client, booking.provider_id);
      const free = await BookingAmendmentRepository.providerScheduleFree({
        providerId: booking.provider_id, from, to, excludeBookingId: booking.id, forUpdate: true,
      }, client);
      return !free;
    });
    if (conflict) {
      await BookingAmendmentRepository.appendEvent(String(amendment.id), 'provider_rejected', 'system', null, {
        reason: 'PROVIDER_SLOT_CONFLICT', window: { from: from.toISOString(), to: to.toISOString() },
      });
      return fail(res, 409, 'The requested extension overlaps another assignment for this provider', 'PROVIDER_SLOT_CONFLICT');
    }

    const { delta, ratePerMinute } = await BookingAmendmentRepository.computeExtendDelta(booking.subservice_id, extraMinutes);
    const expiresAt = new Date(Date.now() + QUOTE_VALIDITY_MINUTES * 60000);

    const updated = await BookingAmendmentRepository.transition({
      id: String(amendment.id),
      expectedVersion: Number(amendment.version),
      fromStatuses: ['requested'],
      toStatus: 'quoted',
      deltaAmount: delta,
      expiresAt,
      markQuoted: true,
      proposedSnapshot: {
        extra_minutes: extraMinutes,
        new_planned_end_time: to.toISOString(),
        delta_amount: delta,
        rate_per_minute: ratePerMinute,
        computed_by: 'server',
      },
    });
    if (!updated) return fail(res, 409, 'Extension request changed concurrently; please retry', 'CONCURRENT_MODIFICATION');

    await BookingAmendmentRepository.appendEvent(String(amendment.id), 'quoted', 'provider', booking.provider_id || null, {
      delta_amount: delta, new_planned_end_time: to.toISOString(),
    });

    sendNotification(booking.user_id, 'Extension quote ready',
      `Your provider confirmed availability. Extending by ${extraMinutes} minutes costs ₹${delta}. Approve to continue.`,
      'booking_alert', { booking_id: booking.id, amendment_id: String(amendment.id), delta_amount: delta }).catch(() => {});

    res.json({ message: 'Extension quoted', amendment: shapeAmendment(updated) });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

// @desc    Provider declines the extension request; booking unchanged.
// @route   POST /api/bookings/:id/extend/reject
export const rejectExtend = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const booking = await BookingAmendmentRepository.getBooking(req.params.id);
    if (!booking) return fail(res, 404, 'Booking not found', 'NOT_FOUND');
    if (!(await assertAssignedProvider(req, booking.provider_id, res))) return;

    const amendment = await findOpenAmendment(booking.id, 'extend_time', 'requested');
    if (!amendment) return fail(res, 404, 'No pending extension request to reject', 'NO_REQUEST');

    const updated = await BookingAmendmentRepository.transition({
      id: String(amendment.id), expectedVersion: Number(amendment.version),
      fromStatuses: ['requested'], toStatus: 'provider_rejected',
    });
    if (!updated) return fail(res, 409, 'Extension request changed concurrently; please retry', 'CONCURRENT_MODIFICATION');

    await BookingAmendmentRepository.appendEvent(String(amendment.id), 'provider_rejected', 'provider', booking.provider_id || null, {
      reason: req.body?.reason || null,
    });
    sendNotification(booking.user_id, 'Extension declined',
      `Your provider could not extend booking ${booking.booking_id}. The service continues as originally scheduled.`,
      'booking_alert', { booking_id: booking.id, amendment_id: String(amendment.id) }).catch(() => {});

    res.json({ message: 'Extension rejected', amendment: shapeAmendment(updated) });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

// @desc    Customer approves; THIS is the only step that mutates the booking.
// @route   POST /api/bookings/:id/extend/approve
export const approveExtend = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const booking = await BookingAmendmentRepository.getBooking(req.params.id);
    if (!booking) return fail(res, 404, 'Booking not found', 'NOT_FOUND');
    if (!(await assertOwner(req, booking.user_id, res))) return;

    const amendment = await findOpenAmendment(booking.id, 'extend_time', 'quoted');
    if (!amendment) return fail(res, 409, 'No pending extension quote to approve', 'NO_QUOTE');
    if (isExpired(amendment)) {
      await BookingAmendmentRepository.transition({
        id: String(amendment.id), expectedVersion: Number(amendment.version),
        fromStatuses: ['quoted'], toStatus: 'expired',
      });
      return fail(res, 410, 'This extension quote has expired; ask the provider for a new one', 'QUOTE_EXPIRED');
    }

    const extraMinutes = Number(amendment.extra_minutes);
    const delta = Number(amendment.delta_amount);
    const from = new Date(booking.planned_end_time as Date);
    const to = new Date(from.getTime() + extraMinutes * 60000);
    const amendId = String(amendment.id);

    // Approval + application in ONE transaction: lock the amendment, re-check
    // overlap + non-terminal booking under a compare-and-swap, then write money.
    const outcome = await withTransaction(db, async (client) => {
      const locked = await BookingAmendmentRepository.findByIdForUpdate(amendId, client);
      if (!locked || locked.status !== 'quoted' || isExpired(locked)) {
        return { code: 'CONFLICT' as const };
      }
      if (booking.provider_id) {
        // Provider-scope advisory lock shared with dispatch/quote. Ensures a
        // concurrent assignment for the same provider cannot slip a new
        // booking into the extension window between our overlap check and
        // the money write below.
        await lockProviderAdvisory(client, booking.provider_id);
        const free = await BookingAmendmentRepository.providerScheduleFree({
          providerId: booking.provider_id, from, to, excludeBookingId: booking.id, forUpdate: true,
        }, client);
        if (!free) return { code: 'CONFLICT_SLOT' as const };
      }
      const refreshed = await BookingAmendmentRepository.getBooking(booking.id, client);
      if (!refreshed || TERMINAL_STATUSES.includes(refreshed.status) || !canBeExtended(refreshed.status)) {
        return { code: 'TERMINAL' as const };
      }

      const appliedBooking = await BookingAmendmentRepository.applyExtendDelta({
        bookingId: booking.id, expectedVersion: refreshed.version, extraMinutes, delta,
      }, client);
      if (!appliedBooking) return { code: 'VERSION' as const };

      // customer_approved then applied, two transitions, same txn.
      const approved = await BookingAmendmentRepository.transition({
        id: amendId, expectedVersion: Number(locked.version), fromStatuses: ['quoted'],
        toStatus: 'customer_approved', markCustomerApproved: true,
      }, client);
      if (!approved) return { code: 'CONFLICT' as const };
      const applied = await BookingAmendmentRepository.transition({
        id: amendId, expectedVersion: Number(approved.version), fromStatuses: ['customer_approved'],
        toStatus: 'applied', markApplied: true,
      }, client);
      if (!applied) return { code: 'CONFLICT' as const };

      // Delta increases are always collected on online rails: COD is
      // discontinued for new money, regardless of the parent booking method.
      // Historical 'cod' delta rows stay readable and settle in cash.
      const payMethod: 'online' = 'online';
      const payment = await BookingAmendmentRepository.createAmendmentPayment({
        amendmentId: amendId, bookingId: booking.id, amount: delta, method: payMethod,
      }, client);

      await BookingAmendmentRepository.appendEvent(amendId, 'customer_approved', 'customer', booking.user_id, { delta_amount: delta }, client);
      await BookingAmendmentRepository.appendEvent(amendId, 'applied', 'customer', booking.user_id, {
        delta_amount: delta, new_planned_end_time: to.toISOString(), payment_method: payMethod,
      }, client);

      return { code: 'OK' as const, applied, appliedBooking, payment };
    });

    if (outcome.code === 'CONFLICT') return fail(res, 409, 'Extension quote changed concurrently; please retry', 'CONCURRENT_MODIFICATION');
    if (outcome.code === 'CONFLICT_SLOT') return fail(res, 409, 'The extension now overlaps another assignment; ask the provider to re-quote', 'PROVIDER_SLOT_CONFLICT');
    if (outcome.code === 'TERMINAL') return fail(res, 409, 'The booking is no longer in an extendable state', 'BOOKING_NOT_EXTENDABLE');
    if (outcome.code === 'VERSION') return fail(res, 409, 'The booking was updated concurrently (likely completed); please retry', 'BOOKING_CHANGED');

    // Online delta: open an independent collection link (never mutates the
    // original 1:1 payment collection). The explicit amendment_ref makes the
    // payment_link.paid webhook route back to the amendment handler.
    // Legacy COD delta rows stay pending for cash pickup.
    let link = null;
    if (outcome.payment.method === 'online') {
      link = await createAmendmentCollectionLink({
        booking_id: booking.id,
        booking_display_id: booking.booking_id,
        amendment_ref: amendId,
        amount: delta,
      }).catch(() => null);
      if (link) {
        await BookingAmendmentRepository.updateAmendmentPaymentLink({
          amendmentId: amendId, paymentOrderRef: link.payment_link_id, status: 'link_created',
        });
      }
    }

    if (booking.provider_id) {
      sendProviderNotification(booking.provider_id, 'Extension approved',
        `The customer approved a ${extraMinutes}-minute extension for booking ${booking.booking_id}.`,
        'booking_alert', { booking_id: booking.id, amendment_id: amendId }).catch(() => {});
    }

    res.json({
      message: 'Extension applied',
      amendment: shapeAmendment(outcome.applied),
      booking: {
        id: outcome.appliedBooking.id,
        estimated_duration: Number(outcome.appliedBooking.estimated_duration),
        planned_end_time: outcome.appliedBooking.planned_end_time,
        payable_amount: Number(outcome.appliedBooking.payable_amount),
      },
      payment: { amendment_payment: outcome.payment, collection_link: link },
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

// @desc    Customer declines the quoted price; nothing is charged.
// @route   POST /api/bookings/:id/extend/decline
export const declineExtend = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const booking = await BookingAmendmentRepository.getBooking(req.params.id);
    if (!booking) return fail(res, 404, 'Booking not found', 'NOT_FOUND');
    if (!(await assertOwner(req, booking.user_id, res))) return;

    const amendment = await findOpenAmendment(booking.id, 'extend_time', 'quoted');
    if (!amendment) return fail(res, 409, 'No pending extension quote to decline', 'NO_QUOTE');

    const updated = await BookingAmendmentRepository.transition({
      id: String(amendment.id), expectedVersion: Number(amendment.version),
      fromStatuses: ['quoted'], toStatus: 'customer_declined',
    });
    if (!updated) return fail(res, 409, 'Extension quote changed concurrently; please retry', 'CONCURRENT_MODIFICATION');

    await BookingAmendmentRepository.appendEvent(String(amendment.id), 'customer_declined', 'customer', booking.user_id, {});
    if (booking.provider_id) {
      sendProviderNotification(booking.provider_id, 'Extension declined',
        `The customer declined the extension quote for booking ${booking.booking_id}.`,
        'booking_alert', { booking_id: booking.id, amendment_id: String(amendment.id) }).catch(() => {});
    }

    res.json({ message: 'Extension declined', amendment: shapeAmendment(updated) });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

// ─────────────────────────────────────────────────────────────────────────
// REQUEST ADDITIONAL WORK  (spawns a linked CHILD booking)
// ─────────────────────────────────────────────────────────────────────────

// @desc    Customer asks for extra work; the parent is only snapshotted.
// @route   POST /api/bookings/:id/additional-work/request
export const requestAdditionalWork = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const booking = await BookingAmendmentRepository.getBooking(req.params.id);
    if (!booking) return fail(res, 404, 'Booking not found', 'NOT_FOUND');
    if (!(await assertOwner(req, booking.user_id, res))) return;
    if (TERMINAL_STATUSES.includes(booking.status)) {
      return fail(res, 422, 'Additional work cannot be added to a closed job', 'BOOKING_CLOSED');
    }

    const subserviceId = String(req.body.subservice_id || '');
    const quantity = Number(req.body.quantity ?? 1);
    if (!subserviceId) return fail(res, 400, 'subservice_id is required', 'INVALID_SUBSERVICE');
    if (!Number.isInteger(quantity) || quantity < 1) return fail(res, 400, 'quantity must be a positive integer', 'INVALID_QUANTITY');

    const catalog = await getCatalogBatch([subserviceId], [], [], []);
    const sub: any = catalog.subservices.find((s: any) => String(s._id) === subserviceId);
    if (!sub) return fail(res, 400, 'Subservice not found', 'INVALID_SUBSERVICE');

    if (await findOpenAmendment(booking.id, 'additional_work')) {
      return fail(res, 409, 'An additional-work request is already pending on this booking', 'ADDITIONAL_WORK_PENDING');
    }

    const amendment = await BookingAmendmentRepository.createAmendment({
      bookingId: booking.id,
      kind: 'additional_work',
      requestedBy: 'customer',
      subserviceId,
      quantity,
      previousSnapshot: {
        booking_id: booking.booking_id,
        status: booking.status,
        payable_amount: booking.payable_amount,
      },
      proposedSnapshot: { preferred_slot: req.body.preferred_slot || null },
    });

    if (booking.provider_id) {
      sendProviderNotification(booking.provider_id, 'Customer requested additional work',
        `The customer added "${sub.subservice_name || 'a service'}" (x${quantity}) to booking ${booking.booking_id}. Please send a quote.`,
        'booking_alert', { booking_id: booking.id, amendment_id: String(amendment.id) }).catch(() => {});
    }

    res.status(201).json({ message: 'Additional work requested', amendment: shapeAmendment(amendment) });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

// @desc    Provider prices the extra work; the FULL child snapshot is stored.
// @route   POST /api/bookings/:id/additional-work/quote
export const quoteAdditionalWork = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const booking = await BookingAmendmentRepository.getBooking(req.params.id);
    if (!booking) return fail(res, 404, 'Booking not found', 'NOT_FOUND');
    if (!(await assertAssignedProvider(req, booking.provider_id, res))) return;

    const amendment = await findOpenAmendment(booking.id, 'additional_work', 'requested');
    if (!amendment) return fail(res, 404, 'No pending additional-work request to quote', 'NO_REQUEST');

    const subserviceId = String(amendment.subservice_id);
    const quantity = Number(amendment.quantity || 1);
    const catalog = await getCatalogBatch([subserviceId], [], [], []);
    const sub: any = catalog.subservices.find((s: any) => String(s._id) === subserviceId);
    if (!sub) return fail(res, 400, 'Quoted subservice no longer exists', 'INVALID_SUBSERVICE');

    const quote = await pricingEngine.calculateQuote({
      userId: booking.user_id,
      items: [{ subserviceId, quantity, price: Number(sub.base_price || 0) }],
      scheduledDate: booking.planned_end_time || new Date(),
    } as any);
    const delta = Number(quote.final_total ?? quote.subtotal ?? 0);
    const expiresAt = new Date(Date.now() + QUOTE_VALIDITY_MINUTES * 60000);

    const childSnapshot = {
      subservice_id: subserviceId,
      subservice_name: sub.subservice_name || null,
      quantity,
      unit_price: Number(sub.base_price || 0),
      subtotal: quote.subtotal,
      slot_charge: quote.slot_charge,
      tax_amount: quote.tax_amount,
      final_total: delta,
      preferred_slot: amendment.proposed_snapshot?.preferred_slot || null,
      computed_by: 'server',
    };

    const updated = await BookingAmendmentRepository.transition({
      id: String(amendment.id), expectedVersion: Number(amendment.version),
      fromStatuses: ['requested'], toStatus: 'quoted',
      deltaAmount: delta, expiresAt, markQuoted: true, proposedSnapshot: childSnapshot,
    });
    // Re-quote before the customer acts is allowed: revise from 'quoted' too.
    const revised = updated || await BookingAmendmentRepository.transition({
      id: String(amendment.id), expectedVersion: Number(amendment.version),
      fromStatuses: ['quoted'], toStatus: 'quoted',
      deltaAmount: delta, expiresAt, proposedSnapshot: childSnapshot,
    });
    if (!revised) return fail(res, 409, 'Additional-work request changed concurrently; please retry', 'CONCURRENT_MODIFICATION');

    await BookingAmendmentRepository.appendEvent(String(amendment.id), 'quoted', 'provider', booking.provider_id || null, { delta_amount: delta });
    sendNotification(booking.user_id, 'Additional work quote ready',
      `Your provider quoted ₹${delta} for the additional work on booking ${booking.booking_id}. Approve to create it as a linked job.`,
      'booking_alert', { booking_id: booking.id, amendment_id: String(amendment.id), delta_amount: delta }).catch(() => {});

    res.json({ message: 'Additional work quoted', amendment: shapeAmendment(revised) });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

// @desc    Provider declines the additional-work request; parent unchanged.
// @route   POST /api/bookings/:id/additional-work/reject
export const rejectAdditionalWork = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const booking = await BookingAmendmentRepository.getBooking(req.params.id);
    if (!booking) return fail(res, 404, 'Booking not found', 'NOT_FOUND');
    if (!(await assertAssignedProvider(req, booking.provider_id, res))) return;

    const amendment = await findOpenAmendment(booking.id, 'additional_work', 'requested');
    if (!amendment) return fail(res, 404, 'No pending additional-work request to reject', 'NO_REQUEST');

    const updated = await BookingAmendmentRepository.transition({
      id: String(amendment.id), expectedVersion: Number(amendment.version),
      fromStatuses: ['requested'], toStatus: 'provider_rejected',
    });
    if (!updated) return fail(res, 409, 'Request changed concurrently; please retry', 'CONCURRENT_MODIFICATION');

    await BookingAmendmentRepository.appendEvent(String(amendment.id), 'provider_rejected', 'provider', booking.provider_id || null, { reason: req.body?.reason || null });
    sendNotification(booking.user_id, 'Additional work declined',
      `Your provider could not add the requested work to booking ${booking.booking_id}.`,
      'booking_alert', { booking_id: booking.id, amendment_id: String(amendment.id) }).catch(() => {});

    res.json({ message: 'Additional work rejected', amendment: shapeAmendment(updated) });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

// @desc    Customer approves; creates the linked child booking (parent intact).
// @route   POST /api/bookings/:id/additional-work/approve
export const approveAdditionalWork = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const booking = await BookingAmendmentRepository.getBooking(req.params.id);
    if (!booking) return fail(res, 404, 'Booking not found', 'NOT_FOUND');
    if (!(await assertOwner(req, booking.user_id, res))) return;

    // Prefer a fresh quote; fall back to a stranded approval to resume creation.
    let amendment = await findOpenAmendment(booking.id, 'additional_work', 'quoted')
      || await findOpenAmendment(booking.id, 'additional_work', 'customer_approved');
    if (!amendment) return fail(res, 409, 'No pending additional-work quote to approve', 'NO_QUOTE');

    if (amendment.status === 'quoted' && isExpired(amendment)) {
      await BookingAmendmentRepository.transition({
        id: String(amendment.id), expectedVersion: Number(amendment.version),
        fromStatuses: ['quoted'], toStatus: 'expired',
      });
      return fail(res, 410, 'This quote has expired; ask the provider for a new one', 'QUOTE_EXPIRED');
    }

    const amendId = String(amendment.id);

    // Move quoted -> customer_approved (a resumed approval is already there).
    if (amendment.status === 'quoted') {
      const approved = await BookingAmendmentRepository.transition({
        id: amendId, expectedVersion: Number(amendment.version),
        fromStatuses: ['quoted'], toStatus: 'customer_approved', markCustomerApproved: true,
      });
      if (!approved) return fail(res, 409, 'Quote changed concurrently; please retry', 'CONCURRENT_MODIFICATION');
      await BookingAmendmentRepository.appendEvent(amendId, 'customer_approved', 'customer', booking.user_id, { delta_amount: Number(amendment.delta_amount) });
      amendment = approved;
    }

    const snap = amendment.proposed_snapshot || {};
    const childSubserviceId = String(amendment.subservice_id);
    const childQuantity = Number(amendment.quantity || 1);
    const scheduledOverride = snap.preferred_slot ? new Date(snap.preferred_slot) : (booking.planned_end_time || null);

    // createBookingSet opens its OWN transaction; idempotency key guarantees a
    // single child even if this approval is retried after a partial failure.
    let childBookingId: string | null = amendment.child_booking_id ? String(amendment.child_booking_id) : null;
    let childDisplayId: string | null = null;
    if (!childBookingId) {
      try {
        const result = await createBookingSet({
          rawUserId: booking.user_id,
          address: booking.address_id,
          cartLike: { items: [{ subservice_id: childSubserviceId, quantity: childQuantity }], total: 0 },
          payment_method: 'online',
          parent_booking_id: booking.id,
          booking_kind: 'additional_work',
          scheduled_at_override: scheduledOverride ? new Date(scheduledOverride) : null,
          idempotencyKey: `addwork:${amendId}`,
          programmatic: true,
          checkDeletionStatus: true,
        });
        childBookingId = String(result.bookings[0].id);
        childDisplayId = result.bookings[0].booking_id;
      } catch (err: any) {
        if (err instanceof BookingCreationError && err.status === 201) {
          const existing = err.payload?.bookings?.[0];
          if (existing) { childBookingId = String(existing.id); childDisplayId = existing.booking_id; }
        } else {
          // Allocation/creation failed: parent untouched; approval stays for retry.
          throw err;
        }
      }
    }

    const applied = await BookingAmendmentRepository.transition({
      id: amendId, expectedVersion: Number(amendment.version),
      fromStatuses: ['customer_approved'], toStatus: 'applied', markApplied: true, childBookingId,
    });
    if (applied) {
      await BookingAmendmentRepository.appendEvent(amendId, 'applied', 'customer', booking.user_id, { child_booking_id: childBookingId });
    }

    if (booking.provider_id) {
      sendProviderNotification(booking.provider_id, 'Additional work approved',
        `The customer approved additional work for booking ${booking.booking_id}; a linked job was created.`,
        'booking_alert', { booking_id: booking.id, child_booking_id: childBookingId }).catch(() => {});
    }

    res.json({
      message: 'Additional work approved; child booking created',
      amendment: shapeAmendment(applied || amendment),
      child_booking_id: childBookingId,
      child_booking_display_id: childDisplayId,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

// @desc    Customer declines the quoted additional-work price.
// @route   POST /api/bookings/:id/additional-work/decline
export const declineAdditionalWork = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const booking = await BookingAmendmentRepository.getBooking(req.params.id);
    if (!booking) return fail(res, 404, 'Booking not found', 'NOT_FOUND');
    if (!(await assertOwner(req, booking.user_id, res))) return;

    const amendment = await findOpenAmendment(booking.id, 'additional_work', 'quoted');
    if (!amendment) return fail(res, 409, 'No pending quote to decline', 'NO_QUOTE');

    const updated = await BookingAmendmentRepository.transition({
      id: String(amendment.id), expectedVersion: Number(amendment.version),
      fromStatuses: ['quoted'], toStatus: 'customer_declined',
    });
    if (!updated) return fail(res, 409, 'Quote changed concurrently; please retry', 'CONCURRENT_MODIFICATION');

    await BookingAmendmentRepository.appendEvent(String(amendment.id), 'customer_declined', 'customer', booking.user_id, {});
    res.json({ message: 'Additional work declined', amendment: shapeAmendment(updated) });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

// ─────────────────────────────────────────────────────────────────────────
// READS + PAYMENT WEBHOOK
// ─────────────────────────────────────────────────────────────────────────

// @desc    Open amendments for a booking (provider sees requests, customer sees quotes).
// @route   GET /api/bookings/:id/amendments/pending
export const getPendingAmendments = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const booking = await BookingAmendmentRepository.getBooking(req.params.id);
    if (!booking) return fail(res, 404, 'Booking not found', 'NOT_FOUND');
    const isOwner = await (async () => { try { const c = await canonicalUserId(req.user?._id as string); return isAdmin(req) || c === booking.user_id; } catch { return false; } })();
    if (!isOwner) {
      const providerOk = booking.provider_id ? await isProviderFor(req, booking.provider_id) : false;
      if (!providerOk) return fail(res, 403, 'Not authorized for this booking', 'NOT_OWNER');
    }
    await BookingAmendmentRepository.expireStaleQuotes();
    const rows = await BookingAmendmentRepository.findPending(booking.id,
      ['extend_time', 'additional_work'], OPEN_STATUSES);
    res.json({ success: true, amendments: rows.map(shapeAmendment) });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

// @desc    Full amendment history (mutable rows + immutable event log).
// @route   GET /api/bookings/:id/amendments
export const getAmendmentHistory = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const booking = await BookingAmendmentRepository.getBooking(req.params.id);
    if (!booking) return fail(res, 404, 'Booking not found', 'NOT_FOUND');
    const isOwner = await (async () => { try { const c = await canonicalUserId(req.user?._id as string); return isAdmin(req) || c === booking.user_id; } catch { return false; } })();
    const isProvider = booking.provider_id ? await isProviderFor(req, booking.provider_id) : false;
    if (!isOwner && !isProvider) return fail(res, 403, 'Not authorized for this booking', 'NOT_OWNER');

    const amendments = await BookingAmendmentRepository.listByBooking(booking.id);
    const db = getDb();
    const withEvents = [];
    for (const a of amendments) {
      const ev = await db.query(
        `SELECT event, actor, actor_id, detail, created_at FROM booking.booking_amendment_events
         WHERE amendment_id = $1::uuid ORDER BY created_at ASC`,
        [String(a.id)]
      );
      withEvents.push({ ...shapeAmendment(a), events: ev.rows.map(e => ({
        event: e.event, actor: e.actor, actor_id: e.actor_id ? String(e.actor_id) : null, detail: e.detail, created_at: e.created_at,
      })) });
    }
    res.json({ success: true, amendments: withEvents });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

// @desc    Delta-payment status for one amendment.
// @route   GET /api/bookings/:id/amendments/:amendmentId/payment
export const getAmendmentPaymentStatus = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const booking = await BookingAmendmentRepository.getBooking(req.params.id);
    if (!booking) return fail(res, 404, 'Booking not found', 'NOT_FOUND');
    const isOwner = await (async () => { try { const c = await canonicalUserId(req.user?._id as string); return isAdmin(req) || c === booking.user_id; } catch { return false; } })();
    if (!isOwner) {
      const providerOk = booking.provider_id ? await isProviderFor(req, booking.provider_id) : false;
      if (!providerOk) return fail(res, 403, 'Not authorized for this booking', 'NOT_OWNER');
    }
    const payment = await BookingAmendmentRepository.getAmendmentPayment(req.params.amendmentId);
    if (!payment) return fail(res, 404, 'No payment adjustment for this amendment', 'NOT_FOUND');
    res.json({
      success: true,
      payment: {
        id: String(payment.id), amendment_id: String(payment.amendment_id), amount: Number(payment.amount),
        method: payment.method, status: payment.status, payment_order_ref: payment.payment_order_ref,
        transaction_id: payment.transaction_id, collected_at: payment.collected_at,
      },
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

// @desc    Payment-service webhook confirming an amendment delta collection.
// @route   POST /api/bookings/internal/amendment-payment/confirmed  (internal)
export const internalAmendmentPaymentConfirmed = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { amendment_id, transaction_id, webhook_idempotency_key } = req.body;
    if (!amendment_id) return fail(res, 400, 'amendment_id required', 'BAD_REQUEST');

    const existing = await BookingAmendmentRepository.getAmendmentPayment(String(amendment_id));
    if (!existing) return fail(res, 404, 'No payment adjustment for this amendment', 'NOT_FOUND');
    // Idempotent: an already-collected delta stays collected; the unique
    // webhook key on the update below is the real double-collect guard.
    const webhookKey = String(webhook_idempotency_key || transaction_id || `amend:${amendment_id}:confirm`);
    if (existing.status === 'collected') {
      res.json({ success: true, updated: false, idempotent: true });
      return;
    }

    const db = getDb();
    const result = await db.query(
      `UPDATE booking.booking_amendment_payments
       SET status = 'collected',
           transaction_id = COALESCE($2, transaction_id),
           webhook_idempotency_key = $3,
           collected_at = NOW(),
           updated_at = NOW()
       WHERE amendment_id = $1::uuid AND status <> 'collected'
       RETURNING id`,
      [String(amendment_id), transaction_id || null, webhookKey]
    );
    res.json({ success: true, updated: (result.rowCount || 0) > 0, idempotent: (result.rowCount || 0) === 0 });
  } catch (err: any) {
    // A unique-violation on webhook_idempotency_key means a replayed webhook:
    // the delta was already collected, so report idempotent success, not 500.
    if (err?.code === '23505') { res.json({ success: true, updated: false, idempotent: true }); return; }
    res.status(500).json({ error: err.message });
  }
};

/** Resolve whether the caller is the assigned provider (used by read gates). */
const isProviderFor = async (req: AuthRequest, bookingProviderId: string): Promise<boolean> => {
  if (isAdmin(req)) return true;
  let providerUserId: string | null = null;
  try {
    const response = await axios.get(`${PROVIDER_SERVICE_URL}/api/providers/me`, {
      headers: { Authorization: req.headers.authorization },
    });
    providerUserId = String(response.data?.user_id?._id || response.data?.user_id || response.data?.id || '');
  } catch {
    return false;
  }
  const a = await canonicalUserId(providerUserId || '');
  const b = await canonicalUserId(bookingProviderId);
  return !!a && !!b && a === b;
};

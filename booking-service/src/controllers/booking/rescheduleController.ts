/**
 * rescheduleController.ts — customer-initiated reschedule amendment.
 *
 * A NEW 'reschedule' kind on the existing amendment state machine, built with
 * the apply-then-collect architecture proven by approveExtend: the new slot is
 * applied inside ONE transaction (after authoritative schedule validation), and
 * any policy fee is collected AFTERWARD via the existing amendment payment-link
 * infrastructure. Link failure never undoes the apply — it leaves a durable,
 * retryable booking_amendment_payments obligation.
 *
 * Flow:  request (reason + slot -> server-computed fee quote) ->
 *        approve  (transactional apply + fee obligation) ->
 *        decline  (nothing charged).
 *
 * The naive admin PUT /:id/reschedule stays separate; this path is customer-
 * facing and gated by ownership + eligibility + staleness + advisory/row locks.
 */
import { Response } from 'express';
import { AuthRequest } from '../../middleware/authMiddleware';
import { getDb } from '../../config/db';
import { withTransaction, RESCHEDULE_ELIGIBLE_BOOKING_STATUSES } from '@bharatclap/shared';
import {
  BookingAmendmentRepository,
  TERMINAL_STATUSES,
} from '../../repositories/bookingAmendmentRepository';
import {
  ReschedulePolicyRepository,
  resolveRescheduleFee,
} from '../../repositories/reschedulePolicyRepository';
import {
  assertOwner,
  findOpenAmendment,
  isExpired,
  shapeAmendment,
} from './amendmentController';
import {
  sendNotification,
  sendProviderNotification,
  createAmendmentCollectionLink,
} from '../../utils/internalApi';
import { lockProviderAdvisory } from '../../utils/providerLock';
import {
  resolveServiceStart,
  computeServiceWindow,
} from '../../services/scheduleValidation';

const QUOTE_VALIDITY_MINUTES = Number(process.env.AMENDMENT_QUOTE_VALIDITY_MINUTES) || 60;
const PREP_BUFFER_MINUTES = Number(process.env.AMENDMENT_SERVICE_PREP_BUFFER_MINUTES) || 15;
const VALID_REASONS = ['different_time', 'professional_requested'];

/** Pre-service-start statuses a customer may reschedule from. Starting the
 *  service closes the gate; the TERMINAL_STATUSES CAS guard in applyScopeChange
 *  is the hard backstop. ponytail: the list itself is shared, because the naive
 *  lifecycleController gate reads the same one — this is the mutable copy that
 *  this module's `.includes` calls need. */
export const RESCHEDULE_ELIGIBLE: string[] = [...RESCHEDULE_ELIGIBLE_BOOKING_STATUSES];

const fail = (res: Response, status: number, message: string, error?: string): void => {
  res.status(status).json({ error: error || 'RESCHEDULE_ERROR', message });
};

const futureOrNow = (v: any): number => (v ? new Date(v).getTime() : 0);

/** Load the two booking fields getBooking() omits but a reschedule needs. */
const loadRescheduleExtras = async (bookingId: string, client?: any) => {
  const db = client || getDb();
  const res = await db.query(
    `SELECT created_at, booking_time FROM booking.bookings WHERE id = $1::uuid LIMIT 1`,
    [bookingId]
  );
  return res.rows[0] || { created_at: null, booking_time: null };
};

// ─────────────────────────────────────────────────────────────────────────
// REQUEST: customer picks a reason + a new slot -> server quotes the fee.
// ─────────────────────────────────────────────────────────────────────────
// @route   POST /api/bookings/:id/reschedule/request
export const requestReschedule = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const booking = await BookingAmendmentRepository.getBooking(req.params.id);
    if (!booking) return fail(res, 404, 'Booking not found', 'NOT_FOUND');
    if (!(await assertOwner(req, booking.user_id, res))) return;

    if (!RESCHEDULE_ELIGIBLE.includes(booking.status)) {
      return fail(res, 422, 'This booking can no longer be rescheduled (service already started or finished)', 'NOT_RESCHEDULE_ELIGIBLE');
    }

    const reason = String(req.body?.reason || '');
    if (!VALID_REASONS.includes(reason)) {
      return fail(res, 400, `reason must be one of ${VALID_REASONS.join(', ')}`, 'INVALID_REASON');
    }
    const scheduledAtRaw = req.body?.scheduled_at;
    const bookingTimeRaw = req.body?.booking_time;
    if (!scheduledAtRaw) return fail(res, 400, 'scheduled_at (new date) is required', 'MISSING_SCHEDULED_AT');
    const newStart = resolveServiceStart({ scheduledAt: scheduledAtRaw, bookingTime: bookingTimeRaw != null ? String(bookingTimeRaw) : null });
    if (!newStart) return fail(res, 400, 'scheduled_at is not a valid date', 'INVALID_SCHEDULED_AT');
    if (newStart.getTime() <= Date.now()) {
      return fail(res, 422, 'The new slot must be in the future', 'SLOT_NOT_FUTURE');
    }

    if (await findOpenAmendment(booking.id, 'reschedule')) {
      return fail(res, 409, 'A reschedule is already pending on this booking', 'RESCHEDULE_PENDING');
    }

    // Fee comes from the ACTIVE versioned policy (never a client-supplied price).
    const extras = await loadRescheduleExtras(booking.id);
    const policy = await ReschedulePolicyRepository.getActivePolicy();
    const feeInfo = resolveRescheduleFee(policy, {
      status: booking.status,
      created_at: extras.created_at,
      scheduled_at: booking.scheduled_at,
    });

    // PREVIEW ONLY: a non-locking overlap probe for the same provider window.
    // Never authoritative — approve re-validates under advisory + row locks.
    const revisedDuration = booking.estimated_duration > 0 ? booking.estimated_duration : 60;
    const previewWindow = computeServiceWindow({
      serviceStart: newStart, revisedDurationMinutes: revisedDuration, travelMinutes: 0, prepBufferMinutes: PREP_BUFFER_MINUTES,
    });
    let previewAvailable = true;
    if (booking.provider_id) {
      previewAvailable = await BookingAmendmentRepository.providerScheduleFree({
        providerId: booking.provider_id, from: previewWindow.from, to: previewWindow.to, excludeBookingId: booking.id,
      });
    }

    const proposedSnapshot = {
      scheduled_at: newStart.toISOString(),
      booking_time: bookingTimeRaw != null ? String(bookingTimeRaw) : null,
      reschedule_fee: feeInfo.fee,
      reason,
      policy_version: feeInfo.policy_version,
      waiver_reason: feeInfo.waiver_reason,
      free_within_minutes: policy.free_within_minutes,
      // Staleness tokens captured at quote time; approve must see them unchanged.
      booking_version: booking.version,
      provider_id: booking.provider_id,
      estimated_duration: revisedDuration,
      preview_available: previewAvailable,
    };

    const created = await BookingAmendmentRepository.createAmendment({
      bookingId: booking.id,
      kind: 'reschedule',
      requestedBy: 'customer',
      previousSnapshot: {
        scheduled_at: booking.scheduled_at?.toISOString() || null,
        booking_time: extras.booking_time ?? null,
        payable_amount: booking.payable_amount,
      },
      proposedSnapshot,
    });

    // Immediately move requested -> quoted with the fee + expiry (mirrors the
    // extend quote step, but the SERVER prices it in the same customer request).
    const expiresAt = new Date(Date.now() + QUOTE_VALIDITY_MINUTES * 60000);
    const quoted = await BookingAmendmentRepository.transition({
      id: String(created.id),
      expectedVersion: Number(created.version || 0),
      fromStatuses: ['requested'],
      toStatus: 'quoted',
      deltaAmount: feeInfo.fee,
      expiresAt,
      markQuoted: true,
      proposedSnapshot,
    });
    const amendmentRow = quoted || created;

    res.status(201).json({
      message: 'Reschedule quote created',
      fee: {
        amount: feeInfo.fee,
        waived: feeInfo.waived,
        waiver_reason: feeInfo.waiver_reason,
        policy_version: feeInfo.policy_version,
        explanation: feeInfo.waived
          ? 'Free reschedule'
          : `A reschedule fee of Rs ${feeInfo.fee.toFixed(2)} will apply`,
      },
      preview_available: previewAvailable,
      expires_at: expiresAt.toISOString(),
      amendment: shapeAmendment(amendmentRow),
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

/** Build the next immutable financial snapshot for a reschedule: the current
 *  effective totals + the fee recorded in its OWN reschedule_fee component
 *  (never merged into platform_fee). Derived from the latest snapshot so we
 *  never re-run the live resolver against (possibly changed) config. */
const writeRescheduleSnapshot = async (client: any, booking: any, fee: number, latest: any) => {
  if (latest) {
    return BookingAmendmentRepository.writeFinancialSnapshot({
      bookingId: booking.id,
      reason: 'Reschedule fee applied',
      grossServiceValue: Number(latest.base_price || 0),
      serviceGstRatePct: Number(latest.service_gst_rate_pct || 0),
      serviceGstAmount: Number(latest.service_gst_amount || 0),
      platformFee: Number(latest.platform_fee || 0),
      platformFeeBase: Number(latest.platform_fee_base || 0),
      platformFeeGst: Number(latest.platform_fee_gst || 0),
      commissionPct: Number(latest.commission_pct || 0),
      commissionAmount: Number(latest.commission_amount || 0),
      commissionGstAmount: Number(latest.commission_gst_amount || 0),
      tdsAmount: Number(latest.tds_amount || 0),
      tcsAmount: Number(latest.tcs_amount || 0),
      providerNet: Number(latest.provider_net_amount ?? latest.provider_share ?? 0),
      customerPayable: Number(latest.customer_payable || 0) + fee,
      codDueAmount: Number(latest.cod_due_amount || 0),
      taxRegime: latest.tax_regime || 'STANDARD_TCS',
      commissionRuleVersion: latest.commission_rule_version != null ? Number(latest.commission_rule_version) : null,
      commissionRuleSource: latest.commission_rule_source || 'carry_forward',
      platformFeeRuleVersion: latest.platform_fee_rule_version != null ? Number(latest.platform_fee_rule_version) : null,
      platformFeeSource: latest.platform_fee_source || 'carry_forward',
      taxConfigVersion: latest.tax_config_version || 'carry_forward',
      taxConfigSource: latest.tax_config_source || 'carry_forward',
      calcInputs: { base_snapshot_version: latest.snapshot_version, reschedule_fee: fee, derived_from: 'latest_snapshot' },
      discountAmount: Number(latest.discount_amount || 0),
      couponCode: latest.coupon_code ?? null,
      rescheduleFee: fee,
    }, client);
  }
  // No prior snapshot (legacy booking): book from the post-apply booking money.
  return BookingAmendmentRepository.writeFinancialSnapshot({
    bookingId: booking.id,
    reason: 'Reschedule fee applied',
    grossServiceValue: Number(booking.service_price || 0),
    serviceGstRatePct: 0,
    serviceGstAmount: 0,
    platformFee: 0,
    platformFeeBase: 0,
    platformFeeGst: 0,
    commissionPct: 0,
    commissionAmount: 0,
    commissionGstAmount: 0,
    tdsAmount: 0,
    tcsAmount: 0,
    providerNet: 0,
    customerPayable: Number(booking.payable_amount || 0),
    codDueAmount: 0,
    taxRegime: 'STANDARD_TCS',
    commissionRuleVersion: null,
    commissionRuleSource: 'no_snapshot',
    platformFeeRuleVersion: null,
    platformFeeSource: 'no_snapshot',
    taxConfigVersion: 'no_snapshot',
    taxConfigSource: 'no_snapshot',
    calcInputs: { derived_from: 'booking_columns', reschedule_fee: fee },
    rescheduleFee: fee,
  }, client);
};

// ─────────────────────────────────────────────────────────────────────────
// APPROVE: customer accepts the quote -> APPLY the slot (transactional) then
//          collect any fee (post-commit link). This is the only mutating step.
// ─────────────────────────────────────────────────────────────────────────
// @route   POST /api/bookings/:id/reschedule/approve
export const approveReschedule = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const booking = await BookingAmendmentRepository.getBooking(req.params.id);
    if (!booking) return fail(res, 404, 'Booking not found', 'NOT_FOUND');
    if (!(await assertOwner(req, booking.user_id, res))) return;

    if (!RESCHEDULE_ELIGIBLE.includes(booking.status)) {
      return fail(res, 422, 'This booking can no longer be rescheduled', 'NOT_RESCHEDULE_ELIGIBLE');
    }

    const amendment = await findOpenAmendment(booking.id, 'reschedule', 'quoted');
    if (!amendment) return fail(res, 409, 'No pending reschedule quote to approve', 'NO_QUOTE');
    if (isExpired(amendment)) {
      await BookingAmendmentRepository.transition({
        id: String(amendment.id), expectedVersion: Number(amendment.version),
        fromStatuses: ['quoted'], toStatus: 'expired',
      });
      return fail(res, 410, 'This reschedule quote has expired; request a new one', 'QUOTE_EXPIRED');
    }

    const snap = amendment.proposed_snapshot || {};
    const fee = Number(amendment.delta_amount ?? snap.reschedule_fee ?? 0);
    const newStartRaw = snap.scheduled_at;
    if (!newStartRaw) return fail(res, 409, 'Reschedule quote is missing its new slot', 'INVALID_QUOTE');
    const newStart = resolveServiceStart({ scheduledAt: newStartRaw, bookingTime: snap.booking_time });
    if (!newStart) return fail(res, 409, 'Reschedule quote has an invalid new slot', 'INVALID_QUOTE');
    const revisedDuration = Number(snap.estimated_duration) > 0 ? Number(snap.estimated_duration) : (booking.estimated_duration > 0 ? booking.estimated_duration : 60);
    const amendId = String(amendment.id);

    const outcome = await withTransaction(db, async (client) => {
      // Lock the amendment + the booking row (FOR UPDATE) before re-deciding.
      const locked = await BookingAmendmentRepository.findByIdForUpdate(amendId, client);
      if (!locked || locked.status !== 'quoted' || isExpired(locked)) {
        return { code: 'CONFLICT' as const };
      }
      await client.query(
        `SELECT id FROM booking.bookings WHERE id = $1::uuid FOR UPDATE`,
        [booking.id]
      );
      const refreshed = await BookingAmendmentRepository.getBooking(booking.id, client);
      if (!refreshed || TERMINAL_STATUSES.includes(refreshed.status)) {
        return { code: 'TERMINAL' as const };
      }
      if (!RESCHEDULE_ELIGIBLE.includes(refreshed.status)) {
        return { code: 'NOT_ELIGIBLE' as const };
      }

      // Staleness: the quote was priced against a specific booking version +
      // provider. If either moved since quoting, refuse rather than apply a
      // decision the customer never saw.
      const quoteBookingVersion = Number(snap.booking_version);
      const quoteProviderId = snap.provider_id != null ? String(snap.provider_id) : null;
      if (Number.isFinite(quoteBookingVersion) && refreshed.version !== quoteBookingVersion) {
        return { code: 'STALE' as const };
      }
      if (quoteProviderId != null && String(refreshed.provider_id ?? '') !== quoteProviderId) {
        return { code: 'STALE' as const };
      }

      // Authoritative schedule re-validation under advisory + row locks.
      const window = computeServiceWindow({
        serviceStart: newStart, revisedDurationMinutes: revisedDuration, travelMinutes: 0, prepBufferMinutes: PREP_BUFFER_MINUTES,
      });
      if (refreshed.provider_id) {
        await lockProviderAdvisory(client, refreshed.provider_id);
        const free = await BookingAmendmentRepository.providerScheduleFree({
          providerId: refreshed.provider_id, from: window.from, to: window.to, excludeBookingId: booking.id, forUpdate: true,
        }, client);
        if (!free) return { code: 'CONFLICT_SLOT' as const };
      }

      // Apply slot + fee in the SAME CAS write (grossDelta=0, payableDelta=fee).
      const appliedBooking = await BookingAmendmentRepository.applyScopeChange({
        bookingId: booking.id,
        expectedVersion: refreshed.version,
        grossDelta: 0,
        payableDelta: fee,
        scheduledAt: newStart,
        bookingTime: snap.booking_time ?? null,
        plannedEndTime: window.revisedEnd,
      }, client);
      if (!appliedBooking) return { code: 'VERSION' as const };

      // Next immutable snapshot with the fee in its own component. A null write
      // (ON CONFLICT DO NOTHING lost the race) must roll the WHOLE txn back —
      // never commit an applied amendment whose snapshot vanished.
      const latest = await BookingAmendmentRepository.getLatestFinancialSnapshot(booking.id, client);
      const snapshotWrite = await writeRescheduleSnapshot(client, { ...booking, ...appliedBooking }, fee, latest);
      if (!snapshotWrite) return { code: 'VERSION' as const };

      const approved = await BookingAmendmentRepository.transition({
        id: amendId, expectedVersion: Number(locked.version), fromStatuses: ['quoted'],
        toStatus: 'customer_approved', markCustomerApproved: true,
        proposedSnapshot: { ...snap, applied_scheduled_at: newStart.toISOString(), pricing_snapshot_version: snapshotWrite.snapshotVersion },
      }, client);
      if (!approved) return { code: 'CONFLICT' as const };
      const applied = await BookingAmendmentRepository.transition({
        id: amendId, expectedVersion: Number(approved.version), fromStatuses: ['customer_approved'],
        toStatus: 'applied', markApplied: true,
      }, client);
      if (!applied) return { code: 'CONFLICT' as const };

      let payment: any = null;
      if (fee > 0) {
        payment = await BookingAmendmentRepository.createAmendmentPayment({
          amendmentId: amendId, bookingId: booking.id, amount: fee, method: 'online',
        }, client);
      }

      await BookingAmendmentRepository.appendEvent(amendId, 'customer_approved', 'customer', booking.user_id, { reschedule_fee: fee }, client);
      await BookingAmendmentRepository.appendEvent(amendId, 'applied', 'customer', booking.user_id, {
        reschedule_fee: fee, new_scheduled_at: newStart.toISOString(), pricing_snapshot_version: snapshotWrite.snapshotVersion,
      }, client);

      return { code: 'OK' as const, applied, appliedBooking, payment, snapshotVersion: snapshotWrite.snapshotVersion };
    });

    if (outcome.code === 'CONFLICT') return fail(res, 409, 'Reschedule quote changed concurrently; please retry', 'CONCURRENT_MODIFICATION');
    if (outcome.code === 'TERMINAL') return fail(res, 409, 'The booking is no longer reschedulable', 'BOOKING_NOT_RESCHEDULABLE');
    if (outcome.code === 'NOT_ELIGIBLE') return fail(res, 409, 'Service has started; this booking can no longer be rescheduled', 'NOT_RESCHEDULE_ELIGIBLE');
    if (outcome.code === 'STALE') return fail(res, 409, 'The booking changed since the quote; request a new reschedule', 'AMENDMENT_STALE');
    if (outcome.code === 'CONFLICT_SLOT') return fail(res, 409, 'The new slot now overlaps another assignment; choose a different time', 'PROVIDER_SLOT_CONFLICT');
    if (outcome.code === 'VERSION') return fail(res, 409, 'The booking was updated concurrently; please retry', 'BOOKING_CHANGED');

    // Apply committed. Collect the fee AFTER the transaction. A link failure
    // leaves the obligation pending (reschedule stays applied) — never undone.
    let link = null;
    if (fee > 0) {
      const existing = await BookingAmendmentRepository.getAmendmentPayment(amendId);
      if (existing?.status === 'link_created' && existing?.payment_order_ref) {
        // Retry: reuse the existing durable link rather than minting a second one.
        link = { payment_link_id: existing.payment_order_ref, reused: true };
      } else {
        link = await createAmendmentCollectionLink({
          booking_id: booking.id, booking_display_id: booking.booking_id, amendment_ref: amendId, amount: fee,
        }).catch(() => null);
        if (link) {
          await BookingAmendmentRepository.updateAmendmentPaymentLink({
            amendmentId: amendId, paymentOrderRef: link.payment_link_id, status: 'link_created',
          }).catch(() => {});
        }
      }
    }

    sendNotification(booking.user_id, 'Booking rescheduled',
      `Your booking ${booking.booking_id} has been moved to a new time.`,
      'booking_alert', { booking_id: booking.id, amendment_id: amendId }).catch(() => {});
    if (booking.provider_id) {
      sendProviderNotification(booking.provider_id, 'Booking rescheduled',
        `The customer rescheduled booking ${booking.booking_id} to a new time.`,
        'booking_alert', { booking_id: booking.id, amendment_id: amendId }).catch(() => {});
    }

    res.json({
      message: fee > 0 ? 'Reschedule applied; fee collected via payment link' : 'Reschedule applied',
      amendment: shapeAmendment(outcome.applied),
      booking: {
        id: outcome.appliedBooking.id,
        scheduled_at: outcome.appliedBooking.scheduled_at,
        planned_end_time: outcome.appliedBooking.planned_end_time,
        payable_amount: Number(outcome.appliedBooking.payable_amount),
      },
      payment: {
        amount: fee,
        status: fee > 0 ? (outcome.payment?.status || 'pending') : 'waived',
        collection_link: link,
      },
      pricing_snapshot_version: outcome.snapshotVersion,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

// ─────────────────────────────────────────────────────────────────────────
// DECLINE: customer rejects the quote -> nothing is charged, booking untouched.
// ─────────────────────────────────────────────────────────────────────────
// @route   POST /api/bookings/:id/reschedule/decline
export const declineReschedule = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const booking = await BookingAmendmentRepository.getBooking(req.params.id);
    if (!booking) return fail(res, 404, 'Booking not found', 'NOT_FOUND');
    if (!(await assertOwner(req, booking.user_id, res))) return;

    const amendment = await findOpenAmendment(booking.id, 'reschedule', 'quoted');
    if (!amendment) return fail(res, 409, 'No pending reschedule quote to decline', 'NO_QUOTE');

    const updated = await BookingAmendmentRepository.transition({
      id: String(amendment.id), expectedVersion: Number(amendment.version),
      fromStatuses: ['quoted'], toStatus: 'customer_declined',
    });
    if (!updated) return fail(res, 409, 'Reschedule quote changed concurrently; please retry', 'CONCURRENT_MODIFICATION');

    await BookingAmendmentRepository.appendEvent(String(amendment.id), 'customer_declined', 'customer', booking.user_id, {});
    res.json({ message: 'Reschedule declined; nothing was charged', amendment: shapeAmendment(updated) });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

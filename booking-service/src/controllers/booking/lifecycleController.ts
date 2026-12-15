import { Request, Response } from 'express';
import { AuthRequest } from '../../middleware/authMiddleware';
import { getDb } from '../../config/db';
import { BookingRepository, mapBookingRow } from '../../repositories/bookingRepository';
import {
  sendAdminNotification,
  getActiveMembershipFeatures,
  updateProviderStatusInternal,
  sendNotification,
  sendProviderNotification,
  getProviderByUserId,
  expireJobRequestsForBookings,
  triggerRefundEvaluationInternal,
  cleanupBookingTrackingInternal
} from '../../utils/internalApi';
import { cacheAcceptedBooking, clearBookingCache } from '../../services/bookingCacheService';
import { SlotHoldService } from '../../services/slotHoldService';
import { withTransaction, resolveSettlementType, isVoidBookingStatus, isRescheduleEligibleStatus } from '@bharatclap/shared';
import { dispatchNearbyProviders } from '../../services/bookingDispatchService';
import { logBookingActivity } from '../../utils/activityLogger';
import { CouponRedemptionRepository } from '../../repositories/couponRedemptionRepository';
import { BookingAmendmentRepository } from '../../repositories/bookingAmendmentRepository';
import { onBookingProviderAssigned, onBookingProviderUnassigned, onBookingCancelled } from '../../utils/maskingLifecycleHooks';
import { providerLifecycleBlock } from '../../middleware/providerLifecycle';
import { resolveProviderIdentity, recordAssignmentHistory, type AssignmentSource } from '../../services/assignmentService';
import { lockProviderAdvisory, lockProviderDailyQuotaAdvisory } from '../../utils/providerLock';
import {
  assertWithinDailyLimit,
  getDailyBookingLimit,
} from '../../services/dailyBookingQuota';
import axios from 'axios';

// @desc    Update booking status
// @route   PUT /api/bookings/:id
// @access  Private
export const updateBookingStatus = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const booking = await BookingRepository.findById(req.params.id);

    if (!booking) {
      res.status(404).json({ message: 'Booking not found' });
      return;
    }

    const { status } = req.body;
    // A role string alone is not scope: only an admin holding an ASSIGNED
    // sub-role may bypass the ownership check (F1).
    const isAdmin = (req.user?.role === 'admin' || req.user?.role === 'super_admin') && !!req.user?.admin_role;

    if (status && status !== booking.status) {
      // The scheduled-booking funnel and the post-assignment graph share one
      // status column, so both live here. Assignment is no longer a dead end: a
      // partner can still be replaced, and the payment window resolves into
      // confirmed or failed instead of blocking every later transition.
      const validTransitions: { [key: string]: string[] } = {
        'pending': ['provider_searching', 'confirmed', 'accepted', 'cancelled', 'rejected', 'expired', 'no_availability'],
        'scheduled': ['provider_searching', 'confirmed', 'accepted', 'cancelled', 'rejected', 'expired', 'no_availability'],
        'provider_searching': ['confirmed', 'accepted', 'assigned', 'cancelled', 'rejected', 'unassigned_timeout', 'no_availability', 'expired'],
        'assigned': ['provider_searching', 'provider_accepted', 'accepted', 'confirmed', 'payment_pending', 'payment_failed', 'on_the_way', 'cancelled', 'rejected', 'unassigned_timeout', 'expired'],
        'provider_accepted': ['assigned', 'accepted', 'confirmed', 'payment_pending', 'payment_failed', 'on_the_way', 'cancelled', 'rejected', 'unassigned_timeout', 'expired'],
        'payment_pending': ['confirmed', 'payment_failed', 'cancelled', 'rejected', 'expired'],
        'payment_failed': ['provider_searching', 'assigned', 'cancelled', 'expired'],
        'no_availability': ['provider_searching', 'assigned', 'cancelled', 'expired'],
        'reassigned': ['assigned', 'provider_accepted', 'accepted', 'on_the_way', 'cancelled', 'rejected'],
        'ready_confirmed': ['on_the_way', 'accepted', 'cancelled', 'rejected', 'expired'],
        'confirmed': ['on_the_way', 'delayed', 'cancelled', 'rejected'],
        'accepted': ['on_the_way', 'confirmed', 'delayed', 'cancelled', 'rejected'],
        'on_the_way': ['reached', 'arrived', 'delayed', 'cancelled', 'rejected'],
        'arrived': ['reached', 'waiting_start_otp', 'in_progress', 'cancelled', 'rejected'],
        'reached': ['waiting_start_otp', 'in_progress', 'cancelled', 'rejected'],
        'waiting_start_otp': ['in_progress', 'cancelled', 'rejected'],
        'in_progress': ['waiting_end_otp', 'completed', 'cancelled', 'rejected'],
        'waiting_end_otp': ['service_completed', 'completed', 'cancelled', 'rejected'],
        'service_completed': ['completed', 'cancelled'],
        // A customer who asked to cancel after the partner arrived waits on an
        // admin decision, so this state must lead somewhere.
        'cancellation_requested': ['cancelled', 'arrived', 'waiting_start_otp', 'in_progress', 'service_completed', 'completed'],
        'completed': [],
        'cancelled': [],
        'rejected': ['provider_searching', 'assigned', 'cancelled'],
        'expired': [],
        'refund_processing': [],
        'delayed': ['on_the_way', 'reached', 'arrived', 'cancelled'],
        'unassigned_timeout': ['provider_searching', 'assigned', 'cancelled', 'expired']
      };

      const allowedNext = validTransitions[booking.status] || [];
      if (!allowedNext.includes(status)) {
        res.status(400).json({ 
          message: `Invalid status transition from '${booking.status}' to '${status}'.` 
        });
        return;
      }

      // Authorization & Ownership Verification
      const isCustomerOwner = req.user?._id && (String(booking.user_id) === String(req.user._id));

      let isAssignedProvider = false;
      // bookings.provider_id stores the assigned professional's auth-user id.
      // The provider profile is still loaded for the shared lifecycle gate.
      if (req.user?.role === 'provider' && booking.provider_id
        && String(booking.provider_id) === String(req.user._id)) {
        const prov = await getProviderByUserId(String(req.user._id)).catch(() => null);
        if (prov) {
          const blocked = providerLifecycleBlock(prov as any);
          if (blocked) {
            res.status(blocked.status).json({ code: blocked.code, message: blocked.message });
            return;
          }
          isAssignedProvider = true;
        }
      }

      const providerActions = ['on_the_way', 'arrived', 'reached', 'waiting_start_otp', 'in_progress', 'waiting_end_otp', 'service_completed', 'rejected'];
      // BOOK-01 fix: 'cancelled' is NOT here. Customers must use the dedicated
      // PUT /:id/cancel endpoint (handleCustomerCancellation) which enforces
      // grace-policy fees, Rule 3 admin-review after arrival, refund evaluation,
      // slot release, and amendment delta waiver. The generic status endpoint
      // cannot be used by customers to bypass those rules.
      const customerActions: string[] = [];

      if (providerActions.includes(status)) {
        if (!isAdmin && !isAssignedProvider) {
          res.status(403).json({ message: 'Forbidden: Only the assigned service provider can perform this status update.' });
          return;
        }
      } else if (customerActions.includes(status)) {
        if (!isAdmin && !isCustomerOwner && !isAssignedProvider) {
          res.status(403).json({ message: 'Forbidden: You are not authorized to perform this action.' });
          return;
        }
      } else if (!isAdmin) {
        // Customers attempting 'cancelled' land here → 403 with a redirect hint.
        if (status === 'cancelled' && isCustomerOwner) {
          res.status(403).json({
            code: 'USE_DEDICATED_CANCEL_ENDPOINT',
            message: 'Customer cancellations must use PUT /api/bookings/:id/cancel. This endpoint does not support customer-initiated cancellations.',
          });
          return;
        }
        res.status(403).json({ message: 'Forbidden: Administrator privileges required for this transition.' });
        return;
      }

      // The start of service is a gated transition, not a status label. Only
      // verifyStartOtp may walk a booking into 'in_progress', because that is
      // where the Start OTP (and the face evidence bound to this provider) is
      // checked atomically. Left open, this generic endpoint would let any
      // authenticated provider skip the gate with a single PUT. Admins keep the
      // dedicated FORCE_START / OVERRIDE_OTP actions, which are separately
      // authorized and audited.
      if (status === 'in_progress' && !isAdmin) {
        res.status(409).json({
          code: 'START_REQUIRES_VERIFY_OTP',
          message: "A service can only be started by verifying the Start OTP (POST /api/bookings/:id/verify-start-otp). 'in_progress' cannot be set through this endpoint.",
        });
        return;
      }

      // Proximity check if reached/arrived
      if (status === 'reached' || status === 'arrived') {
        const { providerLat, providerLng } = req.body;
        const address = booking.address;
        if (providerLat && providerLng && address?.latitude && address?.longitude) {
          const destLat = address.latitude;
          const destLng = address.longitude;
          const R = 6371;
          const dLat = (destLat - providerLat) * Math.PI / 180;
          const dLon = (destLng - providerLng) * Math.PI / 180;
          const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) + Math.cos(providerLat * Math.PI / 180) * Math.cos(destLat * Math.PI / 180) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
          const distKm = R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

          if (distKm > 0.1) {
            res.status(400).json({ 
              message: `Server-side GPS Validation Failed: You are ${distKm.toFixed(2)} km away from customer location. Must be within 100m.` 
            });
            return;
          }
        }
      }

      // ── Rejection: provider can't do the job → reassignment ────────────
      // Unlike cancellation, rejection is NOT terminal. The booking goes back
      // to provider_searching for a new partner. The customer's payment is
      // preserved (no refund needed — service continues). The old provider is
      // released and their slot freed. Amendments are NOT waived — they carry
      // over to the replacement provider.
      //
      // The rejecting provider is recorded in booking_previous_providers so
      // the dispatch ranking can exclude them from re-matching.
      //
      // If no replacement is found within REJECTED_REASSIGNMENT_TIMEOUT_MINUTES
      // (default 15), the timeout worker cancels with a full refund.
      let updated: any;
      if (status === 'rejected') {
        const db = getDb();
        const rejectingProviderId = booking.provider_id;
        const reassignmentTimeoutMin = Number(process.env.REJECTED_REASSIGNMENT_TIMEOUT_MINUTES) || 15;
        const searchExpiresAt = new Date(Date.now() + reassignmentTimeoutMin * 60 * 1000);

        updated = await withTransaction(db, async (client: any) => {
          // 1. Status CAS → provider_searching + clear provider + set rejected_at
          //    in one atomic write. The old provider_id is captured for the
          //    history INSERT below.
          const transitionRes = await client.query(
            `UPDATE booking.bookings
             SET status = 'provider_searching',
                 provider_id = NULL,
                 rejected_at = NOW(),
                 provider_search_expires_at = $3,
                 version = version + 1,
                 updated_at = NOW()
             WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1 OR booking_id = $1)
               AND version = $2
             RETURNING id`,
            [booking.id, booking.version, searchExpiresAt]
          );
          if (transitionRes.rows.length === 0) return null;

          // 2. Record the rejecting provider in history (exclusion list for
          //    dispatch ranking). The 'rejected' reason distinguishes this
          //    from timeout-based unassignments.
          if (rejectingProviderId) {
            await client.query(
              `INSERT INTO booking.booking_previous_providers
                 (booking_id, provider_id, accepted_at, unassigned_at, reason)
               VALUES (
                 $1::uuid,
                 (SELECT id FROM auth.users WHERE id = public.try_uuid($2) OR legacy_mongo_id = $2 LIMIT 1),
                 $4, NOW(), 'rejected'
               )`,
              [booking.id, rejectingProviderId, booking.accepted_at || booking.created_at]
            );
          }

          return BookingRepository.findById(transitionRes.rows[0].id);
        });

        if (!updated) {
          res.status(409).json({ message: 'Conflict: booking status already updated' });
          return;
        }

        // Post-commit side effects (non-critical, fire-and-forget)
        SlotHoldService.releaseForBooking(booking.id, 'rejected_reassignment')
          .catch(err => console.error('[BOOKING] Rejection slot release failed:', err?.message));

        // NOTE: amendments are intentionally NOT waived here. The booking
        // continues with a replacement provider and any customer-requested
        // changes (extra services, reschedule) must carry over.

        // Release the old provider via provider-service
        if (rejectingProviderId) {
          const PROV_URL = process.env.PROVIDER_SERVICE_URL || 'http://127.0.0.1:5003';
          axios.post(`${PROV_URL}/api/providers/internal/release`, {
            provider_id: rejectingProviderId,
            booking_id: booking.id
          }, {
            headers: { 'x-internal-service-key': process.env.INTERNAL_SERVICE_KEY || '' }
          }).catch(e => console.error('[BOOKING] Rejection provider release failed:', e.message));
        }

        // Auto-dispatch: find a replacement provider. The dispatch ranking
        // deprioritises providers in booking_previous_providers with reason
        // 'rejected', so the same provider is very unlikely to be re-matched.
        dispatchNearbyProviders(String(booking.id)).catch(err =>
          console.error('[BOOKING] Rejection auto-dispatch failed:', err?.message)
        );

        // Notify the customer that their booking is being reassigned
        sendNotification(
          String(booking.user_id),
          'Booking Reassigned',
          `Your booking ${booking.booking_id} is being reassigned to a new provider.`,
          'booking_alert',
          { booking_id: booking.id }
        ).catch(() => {});

      } else if (status === 'cancelled') {
        const db = getDb();
        const isPaid = booking.payment_status === 'paid' || booking.payment_status === 'completed';
        const adminId = (req.user as any)?._id || 'admin';

        updated = await withTransaction(db, async (client: any) => {
          // 1. Status CAS under row lock
          const transitionRes = await client.query(
            `UPDATE booking.bookings
             SET status = 'cancelled',
                 cancelled_by = $3,
                 cancel_reason = $4,
                 cancelled_at = NOW(),
                 version = version + 1,
                 updated_at = NOW()
             WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1 OR booking_id = $1)
               AND version = $2
             RETURNING id`,
            [
              booking.id,
              booking.version,
              isAdmin ? 'admin' : 'provider',
              req.body.reason || `Cancelled via status endpoint by ${adminId}`,
            ]
          );
          if (transitionRes.rows.length === 0) return null;

          // 2. Refund evaluation outbox — unified event_id ensures at most
          //    one refund across ALL cancel paths (customer / admin / timeout).
          if (isPaid) {
            await client.query(
              `INSERT INTO booking.refund_evaluation_outbox
                 (event_id, booking_id, reason, status)
               VALUES ($1, $2::uuid, 'CUSTOMER_CANCELLATION', 'PENDING')
               ON CONFLICT (event_id) DO NOTHING`,
              [`refund_${booking.id}`, booking.id]
            );
          }

          // 3. Lead refund outbox — keyed on booking_id:provider_id so each
          //    provider on a multi-assignment booking gets exactly one credit.
          if (booking.provider_id) {
            await client.query(
              `INSERT INTO booking.lead_refund_outbox
                 (event_id, booking_id, provider_id, amount, reason, status)
               VALUES ($1, $2::uuid, $3::uuid, $4, $5, 'PENDING')
               ON CONFLICT (event_id) DO NOTHING`,
              [
                `${booking.id}:${booking.provider_id}`,
                booking.id,
                booking.provider_id,
                booking.payable_amount || 0,
                `Cancelled via status endpoint by ${adminId}`,
              ]
            );
          }

          return BookingRepository.findById(transitionRes.rows[0].id);
        });

        if (!updated) {
          res.status(409).json({ message: 'Conflict: booking status already updated' });
          return;
        }
      } else {
        // Non-cancel transitions use the standard atomic path.
        updated = await BookingRepository.atomicStatusTransition(booking.id, [booking.status], status, {}, booking.version);
        if (!updated) {
          res.status(409).json({ message: 'Conflict: booking status already updated' });
          return;
        }
      }

      // Log activity
      await logBookingActivity(
        booking.id,
        `status_update_${status}`,
        (req.user?.role as any) || 'system',
        req.user?._id,
        { previousStatus: booking.status, newStatus: status, reason: req.body.reason }
      );

      // Number masking: terminal states must not leave a callable session
      if (isVoidBookingStatus(status)) {
        onBookingCancelled(booking.id);
      }

      // Tracking cleanup: a finished / cancelled / rejected booking must not
      // leave a live tracking room behind. This ends the customer-facing
      // stream and evicts every socket from `booking:<id>` — the partner's
      // own service tracking is unaffected, only this booking's room.
      if (['completed', 'cancelled', 'rejected'].includes(status)) {
        cleanupBookingTrackingInternal(String(booking.id))
          .catch(err => console.error('[BOOKING] Tracking cleanup failed:', err?.message));
      }

      // Post-commit side effects for cancellation (non-critical, fire-and-forget).
      // The refund and lead-credit are durable in the outbox (above); these are
      // notifications and housekeeping that can safely retry independently.
      if (status === 'cancelled') {
        const isPaid = booking.payment_status === 'paid' || booking.payment_status === 'completed';
        const adminId = (req.user as any)?._id || 'admin';

        // Release the provider's reserved slot back to the pool.
        SlotHoldService.releaseForBooking(booking.id, `cancel:${adminId}`)
          .catch(err => console.error('[BOOKING] Cancel slot release failed:', err?.message));

        // Waive unpaid amendment deltas so no collection job picks them up.
        BookingAmendmentRepository.waiveOpenDeltas(String(booking.id), 'booking_cancelled')
          .catch(() => {});

        // Release the assigned provider and notify them.
        if (booking.provider_id) {
          const PROV_URL = process.env.PROVIDER_SERVICE_URL || 'http://127.0.0.1:5003';
          axios.post(`${PROV_URL}/api/providers/internal/release`, {
            provider_id: booking.provider_id,
            booking_id: booking.id
          }, {
            headers: { 'x-internal-service-key': process.env.INTERNAL_SERVICE_KEY || '' }
          }).catch(e => console.error('[BOOKING] Cancel provider release failed:', e.message));

          sendProviderNotification(
            String(booking.provider_id),
            'Booking Cancelled',
            `Booking ${booking.booking_id} has been cancelled.`,
            'booking_alert',
            { booking_id: booking.id }
          ).catch(() => {});
        }

        // Notify the customer.
        sendNotification(
          String(booking.user_id),
          'Booking Cancelled',
          `Your booking ${booking.booking_id} has been cancelled.${isPaid ? ' A refund will be processed.' : ''}`,
          'booking_alert',
          { booking_id: booking.id }
        ).catch(() => {});
      }

      res.json(updated);
      return;
    }

    res.json(booking);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Assign provider to booking (Internal call from provider-service)
// @route   PUT /api/bookings/internal/:id/assign
// @access  Public (Internal)
export const assignProviderInternal = async (req: Request, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const result = await withTransaction(db, async (client) => {
      // Provider-scope advisory lock shared with extend quote/approve. Serialises
      // the assignment write against any concurrent extension overlap check on
      // the same provider's calendar. Only held for the duration of the txn.
      await lockProviderAdvisory(client, req.body.provider_id);

      // Per-partner dispatch pause (migration 089). The provider-service accept
      // path rejects a paused partner before it ever reaches this endpoint; this
      // is the authoritative backstop inside the assignment transaction, so an
      // offer that was outstanding when the pause landed can never be accepted.
      // A booking that was already accepted before the pause is untouched.
      const pauseRes = await client.query(
        `SELECT dispatch_paused FROM provider.providers
          WHERE id = public.try_uuid($1) OR user_id = public.try_uuid($1) OR legacy_mongo_id = $1
          LIMIT 1`,
        [String(req.body.provider_id)]
      );
      if (pauseRes.rows[0]?.dispatch_paused) {
        throw Object.assign(
          new Error('Provider dispatch is paused.'),
          { status: 403, code: 'PROVIDER_DISPATCH_PAUSED' }
        );
      }

      // ── The daily booking quota (D7 / D21) ───────────────────────────────
      //
      // Both id spaces are needed: the assignment ledger stores the provider
      // DOC id, `booking.bookings.provider_id` stores the auth USER id.
      const identity = await resolveProviderIdentity(client, String(req.body.provider_id));

      // The limit is read FRESH (no cache) so an operator's change applies
      // to the very next assignment attempt.
      const dailyLimit = await getDailyBookingLimit(client);

      // The quota advisory lock is taken BEFORE the conditional UPDATE and is
      // released at COMMIT/ROLLBACK, so the whole "count → assign" sequence is
      // serialised per (provider, IST day). Two concurrent accepts cannot
      // both pass the count check: the second blocks here and then observes
      // the first one's committed ledger row.
      //
      // Lock ordering (D21): the calendar lock above is always taken first and
      // the quota lock LAST, so no cycle can form between the two key spaces.
      if (identity && dailyLimit > 0) {
        await lockProviderDailyQuotaAdvisory(client, identity.userId);
      }

      const bRes = await client.query(
        `UPDATE booking.bookings
         SET provider_id = COALESCE(
               (SELECT user_id FROM provider.providers WHERE id = public.try_uuid($2) OR legacy_mongo_id = $2 LIMIT 1),
               (SELECT id FROM auth.users WHERE id = public.try_uuid($2) OR legacy_mongo_id = $2 LIMIT 1)
             ),
             status = 'accepted',
             accepted_at = NOW(),
             estimated_distance = COALESCE($3, estimated_distance),
             estimated_travel_minutes = COALESCE($4, estimated_travel_minutes),
             estimated_arrival_time = COALESCE($5, estimated_arrival_time),
             navigation_url = COALESCE($6, navigation_url),
             version = version + 1,
             updated_at = NOW()
         WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1 OR booking_id = $1)
           AND status IN ('pending', 'provider_searching')
           AND (provider_search_expires_at IS NULL OR provider_search_expires_at > NOW())
         RETURNING *`,
        [
          req.params.id,
          req.body.provider_id,
          req.body.estimatedDistance || null,
          req.body.estimatedTravelMinutes || null,
          req.body.estimatedArrivalTime ? new Date(req.body.estimatedArrivalTime) : null,
          req.body.navigationUrl || null,
        ]
      );

      if (bRes.rows.length === 0) {
        // Idempotency check: is this booking already assigned to THIS EXACT provider?
        const existing = await client.query(
          `SELECT b.*, p.id as provider_id_val, p.user_id as provider_user_id
           FROM booking.bookings b
           LEFT JOIN provider.providers p ON (p.id = public.try_uuid($2) OR p.user_id = public.try_uuid($2))
           WHERE (b.id = public.try_uuid($1) OR b.legacy_mongo_id = $1 OR b.booking_id = $1)
           LIMIT 1`,
          [req.params.id, req.body.provider_id]
        );

        if (existing.rows.length > 0) {
          const row = existing.rows[0];
          const isSameProvider =
            row.provider_id &&
            (String(row.provider_id) === String(req.body.provider_id) ||
             String(row.provider_id) === String(row.provider_id_val) ||
             String(row.provider_id) === String(row.provider_user_id));

          if (isSameProvider && row.status === 'accepted') {
            return mapBookingRow(row);
          }
        }

        throw new Error('BOOKING_ASSIGNMENT_CONFLICT');
      }

      const assignedBooking = mapBookingRow(bRes.rows[0]);

      // ── The authoritative quota gate ─────────────────────────────────────
      //
      // The count runs in the SAME transaction, AFTER the UPDATE and while
      // the quota advisory lock is held. The assignment being made is
      // excluded from the count, so the decision is
      // `quota_used_today + 1 > limit` → reject.
      //
      // When the gate rejects, the transaction ROLLS BACK: the UPDATE is
      // undone, the booking stays `pending` / `provider_searching`, and NO
      // ledger row is written — the partner is not charged for an assignment
      // that never committed (D19).
      if (identity && dailyLimit > 0) {
        await assertWithinDailyLimit(client, {
          providerDocId: identity.providerId,
          providerUserId: identity.userId,
          excludeBookingId: assignedBooking.id,
          limit: dailyLimit,
        });
      }

      // Outbox event
      const eventId = `provider.assigned:${assignedBooking.id}:${req.body.provider_id}`;
      await client.query(
        `INSERT INTO booking.event_outbox (event_id, event_type, payload, status)
         VALUES ($1, 'ProviderAssigned', $2, 'PENDING')
         ON CONFLICT (event_id) DO NOTHING`,
        [
          eventId,
          JSON.stringify({
            bookingId: assignedBooking.id,
            bookingDisplayId: assignedBooking.booking_id,
            userId: assignedBooking.user_id,
            providerId: String(req.body.provider_id),
            acceptedAt: new Date().toISOString(),
          })
        ]
      );

      // Activity log
      await client.query(
        `INSERT INTO booking.booking_activities (booking_id, action, actor, details)
         VALUES ($1, 'provider_accepted', 'provider', $2)`,
        [
          assignedBooking.id,
          JSON.stringify({ provider_id: req.body.provider_id, status: 'accepted' })
        ]
      );

      // Assignment history: complete audit trail for the partner-accept /
      // auto-dispatch flow (the admin path writes its own rows). Fresh assign
      // has no previous provider, so from_provider_id is NULL.
      //
      // The write is NOT error-swallowed any more: in PostgreSQL an error
      // inside an open transaction aborts it, so the old `.catch()` never
      // protected the assignment — it only hid the failure while the COMMIT
      // silently became a ROLLBACK. The daily quota counts this ledger, so a
      // missing row would mean a counted assignment without a ledger row.
      const source: AssignmentSource =
        req.body.source === 'auto_dispatch' ? 'auto_dispatch' : 'partner_accept';
      if (identity) {
        await recordAssignmentHistory(client, {
          bookingId: assignedBooking.id,
          fromProviderId: null,
          toProviderId: identity.providerId,
          source
        });
      } else {
        console.warn(
          '[ASSIGNMENT HISTORY] Could not resolve the provider identity for booking ' +
            `${assignedBooking.id} — no assignment_history row was written.`
        );
      }

      return assignedBooking;
    });

    if (req.body.provider_id) {
      // ── Slot reservation ────────────────────────────────────────────────
      // The partner is committing this slot to the booking, so reserve it
      // before any side effect runs. A partner already holding that slot for
      // another booking gets the offer back instead of being double-booked.
      const holdOutcome = await SlotHoldService.acquireForBooking(result.id);
      if (!holdOutcome.ok && holdOutcome.reason === 'SLOT_CONFLICT') {
        await db.query(
          `UPDATE booking.bookings
           SET status = 'provider_searching',
               provider_id = NULL,
               accepted_at = NULL,
               version = version + 1,
               updated_at = NOW()
           WHERE id = $1 AND status = 'accepted'`,
          [result.id]
        ).catch(() => {});
        clearBookingCache(result.id).catch(() => {});
        expireJobRequestsForBookings([String(result.id)]).catch(() => {});
        await logBookingActivity(result.id, 'slot_hold_conflict_rollback', 'system', undefined, {
          provider_id: String(req.body.provider_id)
        });
        res.status(409).json({
          code: 'SLOT_CONFLICT',
          message: 'This partner is already committed for that time slot. The request was returned to dispatch.'
        });
        return;
      }

      updateProviderStatusInternal(req.body.provider_id.toString(), true, 'busy');
      cacheAcceptedBooking(
        result.id,
        String(req.body.provider_id),
        result.scheduled_at || new Date(),
        18
      ).catch(() => {});

      // Number masking: open the customer<->provider call session (idempotent,
      // best-effort — the scheduler reconciles terminal bookings)
      onBookingProviderAssigned(result.id);

      sendNotification(
        result.user_id,
        'Booking Accepted by Provider',
        `Your booking ${result.booking_id} has been accepted by the provider. They are assigned to your service.`,
        'booking_alert',
        { booking_id: result.id, provider_id: req.body.provider_id.toString() }
      ).catch(err => console.error('[NOTIFICATION] Failed to send provider assigned notification:', err));
    }

    res.json(result);
  } catch (error: any) {
    if (error.message === 'BOOKING_ASSIGNMENT_CONFLICT') {
      res.status(409).json({ message: 'Job already assigned or unavailable' });
      return;
    }
    if (error.code === 'PROVIDER_DISPATCH_PAUSED') {
      res.status(403).json({
        code: 'PROVIDER_DISPATCH_PAUSED',
        message: 'This partner\'s dispatch is paused by an admin, so the offer cannot be accepted.',
      });
      return;
    }
    if (error.code === 'DAILY_LIMIT_REACHED') {
      // The transaction rolled back: the booking row, `accepted_at` and the
      // assignment ledger are all unchanged.
      res.status(409).json({
        code: 'DAILY_LIMIT_REACHED',
        message: 'This partner has reached their daily booking limit.',
        limit: error.limit,
        used: error.used,
      });
      return;
    }
    res.status(500).json({ message: error.message });
  }
};

// @desc    Compensating unassign provider from booking (Internal call from provider-service on failure)
// @route   PUT /api/bookings/internal/:id/unassign
// @access  Public (Internal)
export const unassignProviderInternal = async (req: Request, res: Response): Promise<void> => {
  try {
    const { provider_id, reason, failureReason, failureSource } = req.body;
    if (!provider_id) {
      res.status(400).json({ message: 'provider_id is required for unassign compensation' });
      return;
    }

    const db = getDb();
    const resUpdate = await db.query(
      `UPDATE booking.bookings
       SET status = 'provider_searching',
           provider_id = NULL,
           accepted_at = NULL,
           estimated_distance = NULL,
           estimated_travel_minutes = NULL,
           estimated_arrival_time = NULL,
           navigation_url = NULL,
           version = version + 1,
           updated_at = NOW()
       WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1 OR booking_id = $1)
         AND (provider_id = public.try_uuid($2) OR provider_id = (SELECT id FROM auth.users WHERE id = public.try_uuid($2) OR legacy_mongo_id = $2 LIMIT 1))
         AND status = 'accepted'
       RETURNING *`,
      [req.params.id, String(provider_id)]
    );

    if (resUpdate.rows.length === 0) {
      res.status(400).json({ 
        message: 'Booking cannot be unassigned (already progressed, reassigned, or invalid state)' 
      });
      return;
    }

    const booking = mapBookingRow(resUpdate.rows[0]);
    await clearBookingCache(booking.id).catch(() => {});
    // The partner gave the slot back — release the reservation with it.
    await SlotHoldService.releaseForBooking(booking.id, 'unassigned').catch((err: any) =>
      console.error('[SLOT HOLD] release on unassign failed:', err.message)
    );
    // Number masking: the old provider's session must die with the assignment
    onBookingProviderUnassigned(booking.id);
    await logBookingActivity(
      booking.id,
      'provider_unassigned_compensation',
      'system',
      String(provider_id),
      { 
        reason: reason || 'Compensating unassign due to provider transaction failure',
        failureReason: failureReason || 'UNKNOWN',
        failureSource: failureSource || 'infrastructure'
      }
    );

    res.json({ success: true, message: 'Booking unassigned successfully', booking });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Cancel booking
// @route   PUT /api/bookings/:id/cancel
// @access  Private
export const cancelBooking = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const booking = await BookingRepository.findById(req.params.id);

    if (!booking) {
      res.status(404).json({ message: 'Booking not found' });
      return;
    }

    if (booking.user_id !== req.user?._id && req.user?.role !== 'admin' && req.user?.role !== 'super_admin') {
      res.status(403).json({ message: 'Not authorized' });
      return;
    }

    const allowedStatuses = ['pending', 'provider_searching', 'confirmed', 'accepted', 'on_the_way'];
    if (!allowedStatuses.includes(booking.status)) {
      res.status(400).json({ message: `Cannot cancel booking in '${booking.status}' status` });
      return;
    }

    const bookingDateTime = new Date(booking.scheduled_at);
    const diff = bookingDateTime.getTime() - Date.now();
    const oneHour = 60 * 60 * 1000;

    if (diff < oneHour) {
      const membership = await getActiveMembershipFeatures(req.user?._id as string);
      const hasFreeCancellation = membership?.role === 'user' && membership?.userConfig?.freeCancellation === true;

      if (!hasFreeCancellation) {
        res.status(400).json({ message: 'Cancellation window closed (within 1 hour of service)' });
        return;
      }
    }

    const { reason } = req.body;
    const currentVersion = booking.version || 1;

    // ATOMIC cancellation version check
    const updated = await BookingRepository.atomicCancel(booking.id, currentVersion, 'customer', reason);

    if (!updated) {
      res.status(409).json({ message: 'Booking was already modified by another request. Please refresh and retry.' });
      return;
    }

    const bUserId = updated.user_id;
    const bProvId = updated.provider_id;

    // Number masking: cancel any live call session immediately
    onBookingCancelled(updated.id);

    // Tracking cleanup: end the booking's tracking room and evict sockets.
    cleanupBookingTrackingInternal(String(updated.id))
      .catch(err => console.error('[BOOKING] Cancel tracking cleanup failed:', err?.message));

    sendNotification(
      bUserId,
      'Booking Cancelled',
      `Your booking ${updated.booking_id} has been successfully cancelled.`,
      'booking_alert',
      { booking_id: updated.id }
    ).catch(err => console.error('[NOTIFICATION] Failed to notify user on cancel:', err));

    if (bProvId) {
      sendProviderNotification(
        bProvId,
        'Booking Cancelled by Customer',
        `Booking ${updated.booking_id} has been cancelled by the customer. Reason: ${reason || 'Not provided'}.`,
        'booking_alert',
        { booking_id: updated.id, cancellation_reason: reason }
      ).catch(err => console.error('[NOTIFICATION] Failed to notify provider on cancel:', err));
    }

    // Release coupon redemption
    await CouponRedemptionRepository.deleteByBookingId(updated.id).catch(() => {});

    // Give the partner's reserved slot back to the pool.
    await SlotHoldService.releaseForBooking(updated.id, `cancelled:${reason || 'customer'}`).catch((err: any) =>
      console.error('[SLOT HOLD] release on cancel failed:', err.message)
    );

    // Amendment deltas: waive unpaid ones immediately so no collection or
    // payout job can pick them up after the cancel; paid ones are refunded
    // through the refund evaluation below (per-delta refund rows).
    await BookingAmendmentRepository.waiveOpenDeltas(String(updated.id), 'booking_cancelled').catch(() => {});

    // Refund evaluation for captured bookings (idempotent at refund-service).
    if (['paid', 'completed'].includes(updated.payment_status)) {
      triggerRefundEvaluationInternal(String(updated.id), 'CUSTOMER_CANCELLATION')
        .catch(err => console.error('[CANCELLATION] Refund evaluation failed:', err?.message));
    }

    // Auto-release provider if assigned
    if (updated.provider_id) {
      const PROV_URL = process.env.PROVIDER_SERVICE_URL || 'http://127.0.0.1:5003';
      axios.post(`${PROV_URL}/api/providers/internal/release`, {
        provider_id: updated.provider_id,
        booking_id: updated.id
      }, {
        headers: { 'x-internal-service-key': process.env.INTERNAL_SERVICE_KEY || '' }
      }).catch(e => console.error('[BOOKING] Failed to release provider on cancel:', e.message));

      // Persist LeadRefundOutbox in PostgreSQL
      const db = getDb();
      await db.query(
        `INSERT INTO booking.lead_refund_outbox (event_id, booking_id, provider_id, amount, reason, status)
         VALUES ($1, $2, $3::uuid, $4, $5, 'PENDING')
         ON CONFLICT (event_id) DO NOTHING`,
        [
          `refund_${updated.id}`,
          updated.id,
          updated.provider_id,
          updated.payable_amount || 0,
          reason || 'Customer cancelled'
        ]
      ).catch(err => console.error('[BOOKING] Failed to create LeadRefundOutbox entry:', err.message));
    }

    sendAdminNotification(
      'Booking Cancelled',
      `Booking ${updated.booking_id} was cancelled by the customer. Reason: ${reason || 'Not provided'}.`,
      'booking_alert',
      { booking_id: updated.id, reason }
    ).catch(console.error);

    res.json({ message: 'Booking cancelled successfully', booking: updated });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get active booking for provider (Internal API)
// @route   GET /api/bookings/internal/active-booking/:providerId
// @access  Public (Internal)
export const getActiveBookingByProvider = async (req: Request, res: Response): Promise<void> => {
  try {
    const { providerId } = req.params;
    const db = getDb();
    const resActive = await db.query(
      `SELECT * FROM booking.bookings
       WHERE (provider_id = public.try_uuid($1) OR provider_id = (SELECT id FROM auth.users WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 LIMIT 1))
         AND status IN ('accepted', 'on_the_way', 'arrived', 'waiting_start_otp', 'in_progress', 'waiting_end_otp', 'service_completed')
         AND deleted_at IS NULL
       LIMIT 1`,
      [providerId]
    );

    const activeBooking = resActive.rows[0] ? mapBookingRow(resActive.rows[0]) : null;
    res.json({
      hasActiveBooking: !!activeBooking,
      booking: activeBooking
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Update booking/order payment status from internal payment service / webhook
// @route   POST /api/bookings/internal/update-payment-status
// @access  Internal
export const updatePaymentStatusInternal = async (req: Request, res: Response): Promise<void> => {
  try {
    const { booking_id, order_id, payment_id, payment_status, payment_method } = req.body;
    const db = getDb();
    const TERMINAL_PAYMENT_STATES = ['paid', 'completed'];

    // The settlement engine keys off booking.payment_method, so an unrecognised
    // method must be rejected here rather than silently becoming 'online' later.
    let resolvedMethod: string | null = null;
    if (payment_method != null) {
      const raw = String(payment_method).trim().toLowerCase();
      const resolved = resolveSettlementType(payment_method);
      resolvedMethod = resolved;
      if (!resolved) {
        res.status(400).json({ message: `UNSUPPORTED_PAYMENT_METHOD: '${raw}'` });
        return;
      }
    }

    if (order_id) {
      await db.query(
        `UPDATE booking.orders
         SET status = $1, updated_at = NOW()
         WHERE id = public.try_uuid($2) OR legacy_mongo_id = $2`,
        [payment_status === 'paid' ? 'completed' : payment_status, order_id]
      );
      await db.query(
        `UPDATE booking.bookings
         SET payment_status = $1,
             payment_id = COALESCE($2::uuid, payment_id),
             payment_link_status = 'linked',
             payment_method = COALESCE($4, payment_method),
             version = version + 1,
             updated_at = NOW()
         WHERE (order_id = public.try_uuid($3) OR order_id = (SELECT id FROM booking.orders WHERE id = public.try_uuid($3) OR legacy_mongo_id = $3 LIMIT 1))
           AND payment_status NOT IN ('paid', 'completed')`,
        [payment_status, payment_id || null, order_id, resolvedMethod]
      );
    } else if (booking_id) {
      await db.query(
        `UPDATE booking.bookings
         SET payment_status = $1,
             payment_id = COALESCE($2::uuid, payment_id),
             payment_link_status = 'linked',
             payment_method = COALESCE($4, payment_method),
             version = version + 1,
             updated_at = NOW()
         WHERE (id = public.try_uuid($3) OR legacy_mongo_id = $3 OR booking_id = $3)
           AND payment_status NOT IN ('paid', 'completed')`,
        [payment_status, payment_id || null, booking_id, resolvedMethod]
      );
    }

    // Money is in: the reservation becomes a booked slot (Diagram step
    // "Confirm booking + outbox event" → "Finalize held slot").
    if (TERMINAL_PAYMENT_STATES.includes(String(payment_status))) {
      let holdBookingId: string | null = booking_id ? String(booking_id) : null;
      if (!holdBookingId && order_id) {
        const ordRes = await db.query(
          `SELECT id FROM booking.bookings WHERE order_id = public.try_uuid($1) LIMIT 1`,
          [String(order_id)]
        );
        holdBookingId = ordRes.rows[0]?.id || null;
      }

      if (holdBookingId) {
        try {
          const booked = await SlotHoldService.finalizeForBooking(holdBookingId);
          if (!booked) {
            // The hold had already lapsed. Money arrived late, so re-reserve
            // and immediately book the slot rather than leaving the booking
            // without a reservation.
            const reacquired = await SlotHoldService.acquireForBooking(holdBookingId);
            if (reacquired.ok) {
              await SlotHoldService.finalizeForBooking(holdBookingId);
            } else {
              console.warn(`[SLOT HOLD] late payment could not re-book slot for ${holdBookingId}:`, reacquired.reason);
              await sendAdminNotification(
                'Slot Conflict After Payment',
                `Payment cleared for booking ${holdBookingId} but the slot could no longer be reserved. Please resolve manually.`,
                'payment_alert',
                { booking_id: holdBookingId }
              ).catch(() => {});
            }
          }
        } catch (err: any) {
          console.error('[SLOT HOLD] finalize on payment failed:', err.message);
        }
      }
    }

    res.status(200).json({ success: true, message: 'Payment status updated' });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Reschedule booking
// @route   PUT /api/bookings/:id/reschedule
// @access  Private
export const rescheduleBooking = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { scheduled_at, booking_time } = req.body;
    if (!scheduled_at) {
      res.status(400).json({ message: 'Scheduled date and time are required' });
      return;
    }

    const booking = await BookingRepository.findById(req.params.id);
    if (!booking) {
      res.status(404).json({ message: 'Booking not found' });
      return;
    }

    if (booking.user_id !== req.user?._id && req.user?.role !== 'admin') {
      res.status(403).json({ message: 'Not authorized' });
      return;
    }

    if (!isRescheduleEligibleStatus(booking.status)) {
      res.status(400).json({ message: 'Cannot reschedule booking in current status' });
      return;
    }

    const db = getDb();
    const resUpdate = await db.query(
      `UPDATE booking.bookings
       SET scheduled_at = $1,
           booking_time = COALESCE($2, booking_time),
           version = version + 1,
           updated_at = NOW()
       WHERE id = $3
       RETURNING *`,
      [new Date(scheduled_at), booking_time || null, booking.id]
    );

    const updated = mapBookingRow(resUpdate.rows[0]);

    sendNotification(
      updated.user_id,
      'Booking Rescheduled',
      `Your booking ${updated.booking_id} has been successfully rescheduled to ${new Date(scheduled_at).toLocaleDateString()} (${booking_time || updated.time_slot}).`,
      'booking_alert',
      { booking_id: updated.id, new_schedule: scheduled_at }
    ).catch(err => console.error('[NOTIFICATION] Failed to notify user on reschedule:', err));

    if (updated.provider_id) {
      sendProviderNotification(
        updated.provider_id,
        'Booking Rescheduled',
        `Booking ${updated.booking_id} has been rescheduled to ${new Date(scheduled_at).toLocaleDateString()} (${booking_time || updated.time_slot}).`,
        'booking_alert',
        { booking_id: updated.id, new_schedule: scheduled_at }
      ).catch(err => console.error('[NOTIFICATION] Failed to notify provider on reschedule:', err));
    }

    res.json({ message: 'Booking rescheduled successfully', booking: updated });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

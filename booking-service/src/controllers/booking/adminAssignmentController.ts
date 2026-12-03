import { Response } from 'express';
import axios from 'axios';
import { AuthRequest } from '../../middleware/authMiddleware';
import { hasAdminPermission } from '../../middleware/authMiddleware';
import { getDb } from '../../config/db';
import { withTransaction, resolveAddressCoordinates } from '@bharatclap/shared';
import { lockProviderAdvisory, lockProviderDailyQuotaAdvisory } from '../../utils/providerLock';
import {
  assertWithinDailyLimit,
  getDailyBookingLimit,
} from '../../services/dailyBookingQuota';
import { mapBookingRow } from '../../repositories/bookingRepository';
import {
  checkAssignEligibility,
  getAssignCandidatesWithQuota,
  getAddressesBatch,
  getUsersBatch,
  sendNotification,
  sendProviderNotification,
  expireJobRequestsForBookings,
  updateProviderStatusInternal
} from '../../utils/internalApi';
import {
  resolveProviderIdentity,
  hardAssignmentGate,
  recordAssignmentHistory,
  emitProviderAssignedOutbox
} from '../../services/assignmentService';
import { onBookingProviderAssigned, onBookingProviderUnassigned } from '../../utils/maskingLifecycleHooks';
import { logBookingActivity } from '../../utils/activityLogger';
import { SlotHoldService } from '../../services/slotHoldService';

const PROVIDER_URL = process.env.PROVIDER_SERVICE_URL || 'http://127.0.0.1:5003';
const INTERNAL_KEY = process.env.INTERNAL_SERVICE_KEY || '';

// Unassigned / search-failed states an admin may assign into. A failed payment
// window clears the partner too, so it belongs on this list.
const ASSIGN_FROM = ['pending', 'provider_searching', 'unassigned_timeout', 'no_availability', 'payment_failed'];
// Assigned-but-not-started states an admin may reassign from. Job start
// (in_progress and beyond) is intentionally excluded.
const REASSIGN_FROM = ['assigned', 'provider_accepted', 'accepted', 'confirmed', 'ready_confirmed', 'on_the_way'];

/**
 * The coordinates of the booking address.
 *
 * The shared resolver is used, so the admin assign path, the scope-change path
 * and the dispatch path all read the address payload the SAME way. An address
 * without a usable coordinate pair yields null — never a guessed position.
 */
async function resolveBookingCoords(addressId: string): Promise<{ latitude: number; longitude: number } | null> {
  const addresses = await getAddressesBatch([String(addressId)]).catch(() => []);
  const address: any = addresses[0];
  if (!address) return null;
  const resolved = resolveAddressCoordinates(address);
  if (!resolved.ok) return null;
  return { latitude: resolved.latitude, longitude: resolved.longitude };
}

/**
 * POST /api/bookings/:id/admin-assign   body { providerId, reason?, override?, overrideDailyLimit? }
 * POST /api/bookings/:id/admin-reassign body { providerId, reason (required), override?, overrideDailyLimit? }
 *
 * Forced assignment that reuses the exact same booking transition, outbox
 * event, masking hooks, and notifications as the normal partner-accept flow.
 * Eligibility (approved / not suspended-blocked / offers service / in area /
 * no time conflict / COD-clear) is enforced by provider-service and can only be
 * bypassed with an override that needs bookings.assign_override + a reason.
 *
 * The DAILY BOOKING LIMIT is a SEPARATE gate with a SEPARATE flag
 * (`overrideDailyLimit`, D17). The pre-existing `override` flag covers the
 * hard/soft eligibility checks and does NOT bypass the daily quota; only an
 * explicit `overrideDailyLimit` + reason + bookings.assign_override does, and
 * it is recorded in `booking.assignment_history.daily_limit_override`.
 */
async function applyAssignment(req: AuthRequest, res: Response, isReassign: boolean): Promise<void> {
  const db = getDb();
  const adminUser = req.user!;
  const providerId = String(req.body.providerId || '').trim();
  const reason: string | null = req.body.reason ? String(req.body.reason).trim() : null;
  const override = req.body.override === true;
  const overrideDailyLimit = req.body.overrideDailyLimit === true;

  if (!providerId) {
    res.status(400).json({ message: 'providerId is required' });
    return;
  }
  if (isReassign && !reason) {
    res.status(400).json({ message: 'A reason is required for reassignment' });
    return;
  }
  if (override && !hasAdminPermission(adminUser, 'bookings', 'assign_override')) {
    res.status(403).json({ message: 'Forbidden: overriding eligibility requires bookings.assign_override' });
    return;
  }
  // The daily-limit override is a distinct, explicit bypass (D17). It needs
  // the same permission AND a reason, so the audit trail always explains WHY
  // the quota was bypassed.
  if (overrideDailyLimit) {
    if (!hasAdminPermission(adminUser, 'bookings', 'assign_override')) {
      res.status(403).json({
        code: 'DAILY_LIMIT_OVERRIDE_FORBIDDEN',
        message: 'Forbidden: overriding the daily booking limit requires bookings.assign_override',
      });
      return;
    }
    if (!reason) {
      res.status(400).json({
        code: 'DAILY_LIMIT_OVERRIDE_REASON_REQUIRED',
        message: 'A reason is required when overriding the daily booking limit',
      });
      return;
    }
  }

  // Pre-load (unlocked) booking to gather eligibility inputs.
  const pre = await db.query(
    `SELECT id, booking_id, user_id, provider_id, status, subservice_id, address_id, scheduled_at, booking_time
     FROM booking.bookings
     WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1 OR booking_id = $1) AND deleted_at IS NULL
     LIMIT 1`,
    [String(req.params.id)]
  );
  if (pre.rows.length === 0) {
    res.status(404).json({ message: 'Booking not found' });
    return;
  }
  const preBooking = pre.rows[0];

  // Non-overridable guard: a booking's customer can never be its own partner.
  const targetIdentity = await resolveProviderIdentity(db, providerId);
  if (!targetIdentity) {
    res.status(400).json({ message: 'Provider not found or deleted' });
    return;
  }
  if (String(preBooking.user_id) === String(targetIdentity.userId)) {
    res.status(400).json({ code: 'CUSTOMER_IS_PROVIDER', message: 'Cannot assign the booking’s own customer as the partner.' });
    return;
  }

  // SOFT eligibility gate (service/area match, time-slot conflicts, COD). These
  // are the only checks override is allowed to relax. The HARD lifecycle checks
  // (exists / not deleted / not suspended-blocked / approved) always run, and
  // are enforced authoritatively inside the transaction below, so override can
  // never place a booking with a suspended, blocked, rejected or unapproved
  // partner — even if provider-service is unreachable.
  let overrideUsed = false;
  if (!override) {
    const coords = await resolveBookingCoords(String(preBooking.address_id));
    const verdict = coords
      ? await checkAssignEligibility({
          providerId: targetIdentity.providerId,
          subserviceId: String(preBooking.subservice_id),
          latitude: coords.latitude,
          longitude: coords.longitude,
          scheduledAt: preBooking.scheduled_at ? new Date(preBooking.scheduled_at).toISOString() : undefined,
          bookingTime: preBooking.booking_time || undefined,
          excludeBookingId: isReassign ? String(preBooking.id) : undefined
        })
      : null;

    if (!verdict) {
      res.status(503).json({ message: 'Eligibility service unavailable. Retry, or assign with an override + reason.' });
      return;
    }
    if (!verdict.eligible) {
      res.status(400).json({
        code: 'PROVIDER_INELIGIBLE',
        message: 'Provider is not eligible for this booking.',
        reasons: verdict.reasons
      });
      return;
    }
  } else {
    overrideUsed = true;
  }

  const allowedFrom = isReassign ? REASSIGN_FROM : ASSIGN_FROM;

  // Authoritative transaction: lock the row, re-check state, mutate, audit.
  let assigned: any;
  let fromUserId: string | null = null;
  let fromProviderId: string | null = null;

  try {
    assigned = await withTransaction(db, async (client) => {
      const lockRes = await client.query(
        `SELECT * FROM booking.bookings
         WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1 OR booking_id = $1) AND deleted_at IS NULL
         FOR UPDATE`,
        [String(req.params.id)]
      );
      if (lockRes.rows.length === 0) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
      const booking = lockRes.rows[0];

      // Provider-scope advisory locks shared with extend quote/approve and
      // dispatch: an admin assign/reassign must serialise against any
      // concurrent extension overlap check on the SAME provider calendar(s).
      // Keyed on the provider USER id — the same value bookings.provider_id
      // (and therefore the extend lock) carries. Sorted acquisition order
      // keeps the two-provider reassign case free of lock-order deadlocks.
      const lockTargets = [String(targetIdentity.userId)];
      if (isReassign && booking.provider_id) lockTargets.push(String(booking.provider_id));
      for (const pid of [...new Set(lockTargets)].sort()) {
        await lockProviderAdvisory(client, pid);
      }

      if (!allowedFrom.includes(booking.status)) {
        throw Object.assign(
          new Error(isReassign
            ? `Cannot reassign a booking in '${booking.status}' status`
            : `Booking is already assigned or in a non-assignable state ('${booking.status}')`),
          { status: 409 }
        );
      }
      if (isReassign) {
        if (!booking.provider_id) {
          throw Object.assign(new Error('Use assign for an unassigned booking'), { status: 409 });
        }
        if (String(booking.provider_id) === String(targetIdentity.userId)) {
          throw Object.assign(new Error('Booking is already assigned to this partner'), { status: 409 });
        }
        fromUserId = String(booking.provider_id);
        const fromIdentity = await resolveProviderIdentity(client, String(booking.provider_id));
        fromProviderId = fromIdentity?.providerId || null;
      }

      // Authoritative HARD gate (runs regardless of override, reads the shared
      // DB so it holds even if provider-service is down). Also re-checks the
      // customer==provider guard against the locked row.
      if (String(booking.user_id) === String(targetIdentity.userId)) {
        throw Object.assign(
          new Error('Cannot assign the booking\u2019s own customer as the partner.'),
          { status: 400, code: 'CUSTOMER_IS_PROVIDER' }
        );
      }
      const gate = await hardAssignmentGate(client, targetIdentity.providerId);
      if (gate) {
        throw Object.assign(new Error(gate.message), { status: 400, code: gate.code });
      }

      // ── The daily booking quota (D15 / D17) ──────────────────────────────
      //
      // The quota lock is ALWAYS taken (uniform lock ordering), even when the
      // override is used, so a concurrent assignment cannot slip past the
      // count while this transaction is in flight.
      //
      // Without `overrideDailyLimit`, a partner who is at the limit is
      // refused with 409 DAILY_LIMIT_REACHED and the transaction rolls back —
      // the operator can then retry with the explicit override + reason.
      const dailyLimit = await getDailyBookingLimit(client);
      if (dailyLimit > 0) {
        await lockProviderDailyQuotaAdvisory(client, targetIdentity.userId);
        if (!overrideDailyLimit) {
          await assertWithinDailyLimit(client, {
            providerDocId: targetIdentity.providerId,
            providerUserId: targetIdentity.userId,
            excludeBookingId: String(booking.id),
            limit: dailyLimit,
          });
        }
      }

      const upd = await client.query(
        `UPDATE booking.bookings
         SET provider_id = $2,
             status = 'accepted',
             accepted_at = NOW(),
             version = version + 1,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [booking.id, targetIdentity.userId]
      );
      const updatedBooking = upd.rows[0];

      // Same event the normal flow emits, so downstream behaves identically.
      await emitProviderAssignedOutbox(client, {
        bookingId: String(updatedBooking.id),
        bookingDisplayId: updatedBooking.booking_id,
        userId: String(updatedBooking.user_id),
        providerId: targetIdentity.providerId,
        source: 'admin'
      });

      await recordAssignmentHistory(client, {
        bookingId: String(updatedBooking.id),
        fromProviderId,
        toProviderId: targetIdentity.providerId,
        assignedBy: adminUser._id,
        source: 'admin',
        overrideUsed,
        dailyLimitOverride: overrideDailyLimit,
        reason
      });

      await client.query(
        `INSERT INTO booking.booking_activities (booking_id, action, actor, details)
         VALUES ($1, $2, 'admin', $3)`,
        [
          updatedBooking.id,
          isReassign ? 'provider_reassigned' : 'provider_assigned',
          JSON.stringify({
            provider_id: targetIdentity.providerId,
            from_provider_id: fromProviderId,
            assigned_by: adminUser._id,
            override_used: overrideUsed,
            daily_limit_override: overrideDailyLimit,
            reason
          })
        ]
      );

      return mapBookingRow(updatedBooking);
    });
  } catch (err: any) {
    const status = err.status || 500;
    if (err.code === 'DAILY_LIMIT_REACHED') {
      res.status(409).json({
        code: 'DAILY_LIMIT_REACHED',
        message: 'This partner has reached their daily booking limit. Retry with the daily-limit override and a reason.',
        limit: err.limit,
        used: err.used,
      });
      return;
    }
    if (status === 404) { res.status(404).json({ message: 'Booking not found' }); return; }
    if (status === 409) { res.status(409).json({ message: err.message }); return; }
    if (status === 400) { res.status(400).json({ code: err.code, message: err.message }); return; }
    console.error('[ADMIN ASSIGN] transaction failed:', err.message);
    res.status(500).json({ message: err.message });
    return;
  }

  // ---- Post-commit side effects (mirrors assignProviderInternal) ----

  // Reserve the partner's slot. Admin overrides win, so a conflict here is
  // reported back rather than undoing the assignment the operator just made.
  const holdOutcome = await SlotHoldService.acquireForBooking(assigned.id, String(adminUser._id)).catch((err: any) => {
    console.error('[ADMIN ASSIGN] slot hold failed:', err.message);
    return null;
  });
  const slotConflict = holdOutcome != null && !holdOutcome.ok && holdOutcome.reason === 'SLOT_CONFLICT';

  // Cancel any open auto-dispatch offers for this booking.
  expireJobRequestsForBookings([String(assigned.id)]).catch(() => {});

  // Mark the new partner busy.
  updateProviderStatusInternal(targetIdentity.providerId, true, 'busy').catch(() => {});

  if (isReassign) {
    // Old partner's masked-call session must die immediately, then a fresh one opens.
    onBookingProviderUnassigned(assigned.id);
    onBookingProviderAssigned(assigned.id);

    // Release the old partner from the job.
    if (fromProviderId) {
      axios.post(`${PROVIDER_URL}/api/providers/internal/release`, {
        provider_id: fromProviderId,
        booking_id: String(assigned.id)
      }, { headers: { 'x-internal-service-key': INTERNAL_KEY } }).catch(e =>
        console.error('[ADMIN REASSIGN] release old provider failed:', (e as any).message)
      );
    }
    if (fromUserId) {
      sendProviderNotification(
        fromUserId,
        'Job Reassigned',
        `Booking ${assigned.booking_id} has been reassigned to another partner by support.`,
        'booking_alert',
        { booking_id: assigned.id, reason: reason || undefined }
      ).catch(() => {});
    }
  } else {
    onBookingProviderAssigned(assigned.id);
  }

  // Customer + new partner notifications (partner name/photo only — never a phone number).
  const [partnerUser] = await getUsersBatch([targetIdentity.userId]).catch(() => []);
  const partnerName = partnerUser?.name || 'Your new partner';
  const partnerPhoto = (partnerUser as any)?.profile_image || undefined;

  sendNotification(
    String(assigned.user_id),
    isReassign ? 'Partner updated for your booking' : 'A partner is assigned to your booking',
    `${partnerName} has been assigned to your booking ${assigned.booking_id}. You can contact them in-app.`,
    'booking_alert',
    { booking_id: assigned.id, provider_id: targetIdentity.providerId, provider_name: partnerName, provider_photo: partnerPhoto }
  ).catch(err => console.error('[ADMIN ASSIGN] customer notify failed:', err?.message));

  sendProviderNotification(
    targetIdentity.userId,
    'New job assigned',
    `You have been assigned booking ${assigned.booking_id}. Please review the job details and proceed.`,
    'booking_alert',
    { booking_id: assigned.id, provider_id: targetIdentity.providerId }
  ).catch(err => console.error('[ADMIN ASSIGN] partner notify failed:', err?.message));

  await logBookingActivity(assigned.id, isReassign ? 'admin_reassigned' : 'admin_assigned', 'admin', adminUser._id, {
    provider_id: targetIdentity.providerId, override_used: overrideUsed, reason
  });

  // Admin panel may show real phone numbers only where it already does; we do
  // not expand that surface here — return masked-safe assignment metadata.
  res.json({
    success: true,
    message: isReassign ? 'Booking reassigned' : 'Provider assigned',
    override_used: overrideUsed,
    daily_limit_override: overrideDailyLimit,
    slot_conflict: slotConflict,
    booking: assigned
  });
}

// @desc    Admin direct assign (unassigned booking)
// @route   POST /api/bookings/:id/admin-assign
// @access  Private/Admin (bookings.assign)
export const adminAssignProvider = async (req: AuthRequest, res: Response): Promise<void> => {
  await applyAssignment(req, res, false);
};

// @desc    Admin reassign (assigned-but-not-started booking)
// @route   POST /api/bookings/:id/admin-reassign
// @access  Private/Admin (bookings.assign; reason mandatory)
export const adminReassignProvider = async (req: AuthRequest, res: Response): Promise<void> => {
  await applyAssignment(req, res, true);
};

// @desc    Eligible-partner picker list for the admin assign UI
// @route   GET /api/bookings/:id/assign-candidates
// @access  Private/Admin (bookings.view)
export const bookingAssignCandidates = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const bookingRes = await db.query(
      `SELECT id, booking_id, subservice_id, address_id, scheduled_at, booking_time
       FROM booking.bookings
       WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1 OR booking_id = $1) AND deleted_at IS NULL
       LIMIT 1`,
      [String(req.params.id)]
    );
    if (bookingRes.rows.length === 0) {
      res.status(404).json({ message: 'Booking not found' });
      return;
    }
    const booking = bookingRes.rows[0];
    const coords = await resolveBookingCoords(String(booking.address_id));
    if (!coords) {
      res.json({ candidates: [], message: 'No address location available for the booking.' });
      return;
    }
    const { candidates, dailyLimit } = await getAssignCandidatesWithQuota({
      subserviceId: String(booking.subservice_id),
      latitude: coords.latitude,
      longitude: coords.longitude,
      scheduledAt: booking.scheduled_at ? new Date(booking.scheduled_at).toISOString() : undefined,
      bookingTime: booking.booking_time || undefined
    });

    // Attach display name + photo (never a phone) so the admin picker is usable.
    const userIds = candidates.map((c: any) => String(c.user_id)).filter(Boolean);
    const users = await getUsersBatch(userIds).catch(() => []);
    const byId: Record<string, any> = {};
    for (const u of users) byId[String((u as any)._id)] = u;
    const enriched = candidates.map((c: any) => {
      const u = byId[String(c.user_id)];
      return { ...c, name: u?.name || 'Partner', photo: u?.profile_image || null };
    });

    res.json({ candidates: enriched, daily_limit: dailyLimit });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

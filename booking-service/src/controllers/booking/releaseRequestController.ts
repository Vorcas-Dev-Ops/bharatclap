import { Response } from 'express';
import axios from 'axios';
import { AuthRequest } from '../../middleware/authMiddleware';
import { getDb } from '../../config/db';
import { mapBookingRow } from '../../repositories/bookingRepository';
import {
  sendAdminNotification,
  sendNotification,
  sendProviderNotification,
  expireJobRequestsForBookings,
  getProviderByUserId
} from '../../utils/internalApi';
import { resolveProviderIdentity } from '../../services/assignmentService';
import { providerLifecycleBlock } from '../../middleware/providerLifecycle';
import { onBookingProviderUnassigned } from '../../utils/maskingLifecycleHooks';
import { logBookingActivity } from '../../utils/activityLogger';

const PROVIDER_URL = process.env.PROVIDER_SERVICE_URL || 'http://127.0.0.1:5003';
const INTERNAL_KEY = process.env.INTERNAL_SERVICE_KEY || '';

// Guardrail so a release request cannot become a free way to decline jobs: at
// most N requests per partner per rolling 7 days. Override via env if ops
// wants a different tolerance. Admins see the running count in the queue.
const RELEASE_WEEK_LIMIT = Number(process.env.RELEASE_REQUEST_WEEK_LIMIT) || 3;

/**
 * Partner-initiated release request.
 *
 * A forced admin assignment (or a just-accepted job) can be released by the
 * partner through a support task rather than silently dropping the customer.
 * The request lands in the admin queue; on approval booking-service unassigns
 * the partner, cancels the masked-call session, returns the booking to
 * provider_searching, and notifies the customer + partner. Rejection keeps the
 * assignment and tells the partner why.
 */

// @desc    Provider requests release from an assigned booking
// @route   POST /api/bookings/:id/release-request   body { reason }
// @access  Private/Provider (assigned partner only)
export const createReleaseRequest = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (req.user?.role !== 'provider') {
      res.status(403).json({ message: 'Only the assigned partner can request a release.' });
      return;
    }
    const reason: string = String(req.body.reason || '').trim();
    if (!reason) {
      res.status(400).json({ message: 'A reason is required' });
      return;
    }

    // Lifecycle gate: a suspended/blocked partner cannot file job actions.
    // provider-service reads status fresh from the DB (not the booking-service
    // 5-min user cache), so this holds even immediately after a suspension.
    const self = await getProviderByUserId(String(req.user._id)).catch(() => null);
    const blocked = providerLifecycleBlock(self as any);
    if (blocked) {
      res.status(blocked.status).json({ code: blocked.code, message: blocked.message });
      return;
    }

    const db = getDb();

    // Rate limit: cap release requests per partner over a rolling week.
    const recentRes = await db.query(
      `SELECT COUNT(*)::int AS n FROM booking.release_requests
       WHERE requested_by::text = $1 AND created_at > NOW() - INTERVAL '7 days'`,
      [String(req.user._id)]
    );
    const recentCount = recentRes.rows[0]?.n ?? 0;
    if (recentCount >= RELEASE_WEEK_LIMIT) {
      res.status(429).json({
        code: 'RELEASE_RATE_LIMITED',
        message: `You have reached the limit of ${RELEASE_WEEK_LIMIT} release requests per week. Please contact support.`,
        recent_count: recentCount
      });
      return;
    }

    const bookingRes = await db.query(
      `SELECT id, booking_id, provider_id, status FROM booking.bookings
       WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1 OR booking_id = $1) AND deleted_at IS NULL
       LIMIT 1`,
      [String(req.params.id)]
    );
    if (bookingRes.rows.length === 0) {
      res.status(404).json({ message: 'Booking not found' });
      return;
    }
    const booking = bookingRes.rows[0];
    if (String(booking.provider_id) !== String(req.user._id)) {
      res.status(403).json({ message: 'You are not the assigned partner for this booking.' });
      return;
    }
    const activeStates = ['accepted', 'confirmed', 'on_the_way', 'arrived', 'reached', 'assigned', 'provider_accepted'];
    if (!activeStates.includes(booking.status)) {
      res.status(400).json({ message: `Booking in '${booking.status}' cannot be released.` });
      return;
    }

    const identity = await resolveProviderIdentity(db, String(req.user._id));
    const providerId = identity?.providerId || String(req.user._id);

    const inserted = await db.query(
      `INSERT INTO booking.release_requests (booking_id, provider_id, requested_by, reason, status)
       VALUES ($1, $2, $3, $4, 'pending')
       ON CONFLICT (booking_id) WHERE status = 'pending' DO NOTHING
       RETURNING id, status, created_at`,
      [booking.id, providerId, String(req.user._id), reason]
    );

    if (inserted.rows.length === 0) {
      res.status(200).json({ message: 'A release request is already pending for this booking.', duplicate: true });
      return;
    }

    await logBookingActivity(booking.id, 'release_requested', 'provider', String(req.user._id), { reason });
    sendAdminNotification(
      'Partner requested job release',
      `Partner requested release from booking ${booking.booking_id}. Reason: ${reason}`,
      'booking_alert',
      { booking_id: String(booking.id), release_request_id: String(inserted.rows[0].id) }
    ).catch(() => {});

    res.status(201).json({ message: 'Release request submitted for admin review', request_id: inserted.rows[0].id });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Admin list of release requests
// @route   GET /api/bookings/release-requests?status=pending
// @access  Private/Admin
export const listReleaseRequests = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const status = String(req.query.status || 'pending');
    const result = await db.query(
      `SELECT rr.id, rr.booking_id, b.booking_id AS booking_display_id, rr.provider_id,
              rr.requested_by, rr.reason, rr.status, rr.handled_by, rr.resolution_note,
              rr.created_at, rr.updated_at,
              (SELECT COUNT(*)::int FROM booking.release_requests rr2
                WHERE rr2.requested_by = rr.requested_by
                  AND rr2.created_at > NOW() - INTERVAL '7 days') AS recent_week_count
       FROM booking.release_requests rr
       JOIN booking.bookings b ON b.id = rr.booking_id
       WHERE ($1 = 'all' OR rr.status = $1)
       ORDER BY rr.created_at DESC
       LIMIT 200`,
      [status]
    );
    res.json(result.rows);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Admin approves/rejects a release request
// @route   POST /api/bookings/release-requests/:requestId/resolve  body { decision, note? }
// @access  Private/Admin (bookings.assign)
export const resolveReleaseRequest = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const decision = String(req.body.decision || '').toLowerCase();
    if (decision !== 'approve' && decision !== 'reject') {
      res.status(400).json({ message: "decision must be 'approve' or 'reject'" });
      return;
    }
    const note: string | null = req.body.note ? String(req.body.note).trim() : null;
    if (decision === 'reject' && !note) {
      res.status(400).json({ message: 'A note is required when rejecting a release request' });
      return;
    }

    const db = getDb();
    const reqRes = await db.query(
      `SELECT rr.*, b.status AS booking_status, b.user_id, b.booking_id AS booking_display_id, b.provider_id AS booking_provider_id
       FROM booking.release_requests rr
       JOIN booking.bookings b ON b.id = rr.booking_id
       WHERE rr.id = public.try_uuid($1)
       LIMIT 1`,
      [String(req.params.requestId)]
    );
    if (reqRes.rows.length === 0) {
      res.status(404).json({ message: 'Release request not found' });
      return;
    }
    const request = reqRes.rows[0];
    if (request.status !== 'pending') {
      res.status(409).json({ message: `Release request already ${request.status}` });
      return;
    }

    const adminId = req.user?._id ? String(req.user._id) : null;

    await db.query(
      `UPDATE booking.release_requests
       SET status = $2, handled_by = $3, resolution_note = $4, updated_at = NOW()
       WHERE id = $1`,
      [request.id, decision === 'approve' ? 'approved' : 'rejected', adminId, note]
    );

    if (decision === 'approve') {
      // Unassign the partner and return the booking to search, cancel the mask.
      const unassigned = await db.query(
        `UPDATE booking.bookings
         SET status = 'provider_searching',
             provider_id = NULL,
             accepted_at = NULL,
             version = version + 1,
             updated_at = NOW()
         WHERE id = $1 AND provider_id = public.try_uuid($2)
         RETURNING *`,
        [request.booking_id, String(request.booking_provider_id)]
      );

      if (unassigned.rows.length > 0) {
        const booking = mapBookingRow(unassigned.rows[0]);
        onBookingProviderUnassigned(booking.id);
        expireJobRequestsForBookings([booking.id]).catch(() => {});

        if (request.provider_id) {
          axios.post(`${PROVIDER_URL}/api/providers/internal/release`, {
            provider_id: String(request.provider_id),
            booking_id: String(booking.id)
          }, { headers: { 'x-internal-service-key': INTERNAL_KEY } }).catch(() => {});
        }

        sendNotification(
          String(booking.user_id),
          'Finding a new partner for you',
          `Your booking ${booking.booking_id} is being reassigned. We'll notify you as soon as a new partner is confirmed.`,
          'booking_alert',
          { booking_id: booking.id }
        ).catch(() => {});

        sendProviderNotification(
          String(request.requested_by),
          'Release approved',
          `You have been released from booking ${request.booking_display_id}.`,
          'booking_alert',
          { booking_id: String(request.booking_id) }
        ).catch(() => {});

        await logBookingActivity(booking.id, 'release_approved', 'admin', adminId || undefined, {
          provider_id: String(request.provider_id), note
        });
      }
    } else {
      sendProviderNotification(
        String(request.requested_by),
        'Release request declined',
        `Your request to be released from booking ${request.booking_display_id} was declined. Note: ${note}`,
        'booking_alert',
        { booking_id: String(request.booking_id) }
      ).catch(() => {});
      await logBookingActivity(request.booking_id, 'release_rejected', 'admin', adminId || undefined, { note });
    }

    res.json({ success: true, decision, message: `Release request ${decision === 'approve' ? 'approved' : 'rejected'}` });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

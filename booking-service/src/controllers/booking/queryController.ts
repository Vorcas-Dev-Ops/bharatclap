import { Request, Response } from 'express';
import { AuthRequest } from '../../middleware/authMiddleware';
import { BookingRepository, mapBookingRow, mapBookingRowWith } from '../../repositories/bookingRepository';
import { SlotCapacityRepository } from '../../repositories/slotCapacityRepository';
import { getDb } from '../../config/db';
import axios from 'axios';
import {
  getProviderByUserId,
  expireJobRequestsForBookings,
  sendNotification,
} from '../../utils/internalApi';
import { GracePolicyRepository } from '../../repositories/gracePolicyRepository';
import { maskPhone } from '../../modules/masking/masking.validators';

/**
 * Number-masking privacy: an app party must never receive the *other* party's
 * real number, so the call can only be placed through the bridged click-to-call
 * endpoint (which routes via the company virtual number). Admin views keep the
 * real numbers for support. This scrubs every shape the counterpart phone can
 * appear in on a booking entity (expanded object, id-expanded user, flat alias).
 */
function redactCounterpartyPhones(entity: any, hide: 'provider' | 'customer'): void {
  if (!entity || typeof entity !== 'object') return;
  const scrub = (obj: any) => {
    if (obj && typeof obj === 'object' && typeof obj.phone === 'string' && obj.phone) {
      obj.phone = maskPhone(obj.phone);
    }
  };
  if (hide === 'provider') {
    scrub(entity.provider);
    if (entity.provider_id && typeof entity.provider_id === 'object') {
      scrub(entity.provider_id);
      scrub(entity.provider_id.user_id);
    }
    if (typeof entity.provider_phone === 'string' && entity.provider_phone) {
      entity.provider_phone = maskPhone(entity.provider_phone);
    }
  } else {
    scrub(entity.user);
    scrub(entity.customer);
    if (entity.user_id && typeof entity.user_id === 'object') {
      scrub(entity.user_id);
    }
    if (typeof entity.customer_phone === 'string' && entity.customer_phone) {
      entity.customer_phone = maskPhone(entity.customer_phone);
    }
  }
}

// @desc    Get all bookings (Admin)
// @route   GET /api/bookings
// @access  Private/Admin
export const getAllBookings = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 20;
    const status = req.query.status as string;
    const search = req.query.search as string;

    const db = getDb();
    const conditions: string[] = ['b.deleted_at IS NULL'];
    const values: any[] = [];

    if (status) {
      values.push(status);
      conditions.push(`b.status = $${values.length}`);
    }

    if (search && search.trim()) {
      values.push(`%${search.trim()}%`);
      const idx = values.length;
      conditions.push(`(b.booking_id ILIKE $${idx} OR b.variant_name ILIKE $${idx} OR u.name ILIKE $${idx} OR u.phone ILIKE $${idx} OR p.name ILIKE $${idx})`);
    }

    const whereClause = conditions.join(' AND ');

    const countRes = await db.query(
      `SELECT COUNT(*)::int AS total
       FROM booking.bookings b
       LEFT JOIN auth.users u ON u.id = b.user_id
       LEFT JOIN auth.users p ON p.id = b.provider_id
       WHERE ${whereClause}`,
      values
    );
    const total = countRes.rows[0]?.total || 0;

    const offset = (page - 1) * limit;
    values.push(limit, offset);

    const dataRes = await db.query(
      `SELECT b.*,
              u.name AS customer_name,
              u.phone AS customer_phone,
              u.email AS customer_email,
              p.name AS provider_name,
              p.phone AS provider_phone,
              p.profile_image AS provider_profile_picture,
              pp.rating_sum AS provider_rating_sum,
              pp.rating_count AS provider_rating_count,
              ss.subservice_name,
              ss.base_price AS subservice_base_price,
              ss.duration AS subservice_duration,
              srv.service_name,
              cat.name AS category_name,
              addr.address_line_1 AS address_line1,
              addr.address_line_2 AS address_line2,
              addr.house_no_building,
              addr.area_locality,
              addr.city,
              addr.state,
              addr.pincode,
              addr.landmark,
              addr.latitude,
              addr.longitude,
              sh.id AS slot_hold_id,
              sh.status AS slot_hold_status,
              sh.provider_id AS slot_hold_provider_id,
              sh.slot_date AS slot_hold_date,
              sh.slot AS slot_hold_slot,
              sh.expires_at AS slot_hold_expires_at,
              sh.released_at AS slot_hold_released_at,
              EXISTS (
                SELECT 1 FROM payment.payments pay
                WHERE pay.booking_id = b.id
                  AND pay.payment_status IN ('Created', 'Attempted', 'Authorized')
              ) AS payment_attempt_open
       FROM booking.bookings b
       LEFT JOIN auth.users u ON u.id = b.user_id
       LEFT JOIN auth.users p ON p.id = b.provider_id
       LEFT JOIN provider.providers pp ON pp.user_id = b.provider_id
       LEFT JOIN catalog.subservices ss ON ss.id = b.subservice_id
       LEFT JOIN catalog.services srv ON srv.id = ss.service_id
       LEFT JOIN catalog.categories cat ON cat.id = srv.category_id
       LEFT JOIN auth.addresses addr ON addr.id = b.address_id
       LEFT JOIN booking.slot_holds sh
         ON sh.booking_id = b.id AND sh.status IN ('HELD', 'BOOKED')
       WHERE ${whereClause}
       ORDER BY b.created_at DESC
       LIMIT $${values.length - 1} OFFSET $${values.length}`,
      values
    );

    const populated = dataRes.rows.map(mapBookingRow);
    res.json({ data: populated, total, page, limit, pages: Math.ceil(total / limit) });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get my bookings (Customer or Provider)
// @route   GET /api/bookings/my
// @access  Private
export const getMyBookings = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 20;

    const provider = req.user?._id ? await getProviderByUserId(String(req.user._id)).catch(() => null) : null;
    const db = getDb();

    // Auto-transition stale unassigned bookings
    try {
      const timedOutRes = await db.query(
        `UPDATE booking.bookings b
         SET status = CASE
               WHEN EXISTS (SELECT 1 FROM provider.job_requests jr WHERE jr.booking_id = b.id)
                 THEN 'unassigned_timeout'
               ELSE 'no_availability'
             END,
             cancelled_at = NOW(),
             cancellation_reason = CASE
               WHEN EXISTS (SELECT 1 FROM provider.job_requests jr WHERE jr.booking_id = b.id)
                 THEN 'No provider accepted within 30 minutes'
               ELSE 'No partner or slot was available for the requested time'
             END,
             version = version + 1,
             updated_at = NOW()
         WHERE b.status IN ('pending', 'provider_searching')
           AND b.provider_id IS NULL
           AND (
             (b.provider_search_expires_at IS NOT NULL AND b.provider_search_expires_at <= NOW())
             OR (b.provider_search_expires_at IS NULL AND b.created_at <= NOW() - INTERVAL '30 minutes')
           )
         RETURNING b.id, b.booking_id, b.user_id, b.status`
      );

      if (timedOutRes.rows.length > 0) {
        const timedOutIds = timedOutRes.rows.map(r => String(r.id));
        expireJobRequestsForBookings(timedOutIds).catch(() => {});
        for (const b of timedOutRes.rows) {
          sendNotification(
            String(b.user_id),
            'Booking Couldn\'t Be Assigned',
            `Sorry! Your booking ${b.booking_id} couldn't be assigned. No provider was available.`,
            'booking_timeout',
            { bookingId: String(b.id), booking_id: b.booking_id, status: b.status }
          ).catch(() => {});
        }
      }
    } catch (err: any) {
      console.warn('[BOOKING SERVICE] Timeout auto-transition warning:', err.message);
    }

    let whereClause = '';
    const values: any[] = [];
    // Financials (commission / provider payout) are only exposed to the provider
    // whose job this is; customers and admins get their own dedicated views.
    let isProviderView = false;

    if (provider && (req.user?.role === 'provider' || req.query.role === 'provider' || req.query.as === 'provider')) {
      isProviderView = true;
      // ponytail: bookings store auth.users UUID in provider_id, not provider.providers UUID
      const providerUserId = String((provider as any).user_id || (provider as any).userId || req.user?._id);
      values.push(providerUserId);
      whereClause = `(b.provider_id = public.try_uuid($1) OR b.provider_id = (SELECT id FROM auth.users WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 LIMIT 1))`;
    } else if (provider) {
      const providerUserId = String((provider as any).user_id || (provider as any).userId || req.user?._id);
      values.push(providerUserId, String(req.user?._id));
      whereClause = `((b.provider_id = public.try_uuid($1) OR b.provider_id = (SELECT id FROM auth.users WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 LIMIT 1))
                   OR (b.user_id = public.try_uuid($2) OR b.user_id = (SELECT id FROM auth.users WHERE id = public.try_uuid($2) OR legacy_mongo_id = $2 LIMIT 1)))`;
    } else {
      values.push(String(req.user?._id));
      whereClause = `(b.user_id = public.try_uuid($1) OR b.user_id = (SELECT id FROM auth.users WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 LIMIT 1))`;
    }

    whereClause += ' AND b.deleted_at IS NULL';

    const countRes = await db.query(
      `SELECT COUNT(*)::int AS total FROM booking.bookings b WHERE ${whereClause}`,
      values
    );
    const total = countRes.rows[0]?.total || 0;

    const offset = (page - 1) * limit;
    values.push(limit, offset);

    const dataRes = await db.query(
      `SELECT b.*,
              u.name AS customer_name,
              u.phone AS customer_phone,
              u.email AS customer_email,
              p.name AS provider_name,
              p.phone AS provider_phone,
              p.profile_image AS provider_profile_picture,
              pp.rating_sum AS provider_rating_sum,
              pp.rating_count AS provider_rating_count,
              ss.subservice_name,
              ss.base_price AS subservice_base_price,
              ss.duration AS subservice_duration,
              srv.service_name,
              cat.name AS category_name,
              addr.address_line_1 AS address_line1,
              addr.address_line_2 AS address_line2,
              addr.house_no_building,
              addr.area_locality,
              addr.city,
              addr.state,
              addr.pincode,
              addr.landmark,
              addr.latitude,
              addr.longitude,
              sh.id AS slot_hold_id,
              sh.status AS slot_hold_status,
              sh.provider_id AS slot_hold_provider_id,
              sh.slot_date AS slot_hold_date,
              sh.slot AS slot_hold_slot,
              sh.expires_at AS slot_hold_expires_at,
              sh.released_at AS slot_hold_released_at,
              EXISTS (
                SELECT 1 FROM payment.payments pay
                WHERE pay.booking_id = b.id
                  AND pay.payment_status IN ('Created', 'Attempted', 'Authorized')
              ) AS payment_attempt_open
       FROM booking.bookings b
       LEFT JOIN auth.users u ON u.id = b.user_id
       LEFT JOIN auth.users p ON p.id = b.provider_id
       LEFT JOIN provider.providers pp ON pp.user_id = b.provider_id
       LEFT JOIN catalog.subservices ss ON ss.id = b.subservice_id
       LEFT JOIN catalog.services srv ON srv.id = ss.service_id
       LEFT JOIN catalog.categories cat ON cat.id = srv.category_id
       LEFT JOIN auth.addresses addr ON addr.id = b.address_id
       LEFT JOIN booking.slot_holds sh
         ON sh.booking_id = b.id AND sh.status IN ('HELD', 'BOOKED')
       WHERE ${whereClause}
       ORDER BY b.created_at DESC
       LIMIT $${values.length - 1} OFFSET $${values.length}`,
      values
    );

    const populated = dataRes.rows.map((row) => {
      const entity = mapBookingRowWith(row, { includeProviderFinancials: isProviderView });
      // A provider listing hides the customer's number; a customer listing hides
      // the provider's number. Neither app ever needs the counterparty's digits.
      redactCounterpartyPhones(entity, isProviderView ? 'customer' : 'provider');
      return entity;
    });
    res.json({ data: populated, total, page, limit, pages: Math.ceil(total / limit) });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get booking by ID
// @route   GET /api/bookings/:id
// @access  Private
export const getBookingById = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const booking = await BookingRepository.findById(req.params.id);
    if (!booking) {
      res.status(404).json({ message: 'Booking not found' });
      return;
    }

    const isOwner = String(booking.user_id) === String(req.user?._id);
    // A role string alone is not scope: only an admin holding an ASSIGNED
    // sub-role may bypass the ownership check (F1).
    const isAdmin = (req.user?.role === 'admin' || req.user?.role === 'super_admin') && !!req.user?.admin_role;
    // bookings.provider_id stores the assigned professional's auth-user id,
    // not the provider-profile id.
    const isProvider = req.user?.role === 'provider'
      && !!req.user._id
      && !!booking.provider_id
      && String(booking.provider_id) === String(req.user._id);

    if (!isOwner && !isAdmin && !isProvider) {
      res.status(403).json({ message: 'Not authorized to view this booking' });
      return;
    }

    // Attach lightweight lineage summaries so the admin/customer UIs can render
    // parent/child chips without a second round-trip. Both queries are cheap
    // (partial index `ix_bookings_parent`) and use the same identity idiom as
    // findById. Errors here fall back to the base booking shape.
    try {
      const db = getDb();
      if (booking.parent_booking_id) {
        const parentRes = await db.query(
          `SELECT b.id, b.booking_id, b.status, b.payable_amount, b.scheduled_at
             FROM booking.bookings b
            WHERE b.id = $1::uuid`,
          [String(booking.parent_booking_id)],
        );
        if (parentRes.rows[0]) {
          (booking as any).parent = mapBookingRowWith(parentRes.rows[0]);
        }
      }
      const childRes = await db.query(
        `SELECT b.id, b.booking_id, b.status, b.payable_amount, b.scheduled_at, b.booking_kind
           FROM booking.bookings b
          WHERE b.parent_booking_id = $1::uuid
            AND b.deleted_at IS NULL
          ORDER BY b.created_at DESC
          LIMIT 20`,
        [String(booking.id)],
      );
      if (childRes.rows.length > 0) {
        (booking as any).children = childRes.rows.map((r: any) => ({
          id: r.id,
          booking_id: r.booking_id,
          status: r.status,
          payable_amount: r.payable_amount,
          scheduled_at: r.scheduled_at,
          booking_kind: r.booking_kind,
        }));
      }
    } catch (lineageErr: any) {
      // Best-effort lineage; do not fail the booking read over it.
      console.warn('[getBookingById] lineage summary skipped:', lineageErr?.message || lineageErr);
    }

    // Authoritative, clock-skew-proof grace countdown data (display-only; the
    // server never trusts these on the write path). Free-cancel/free-modify windows
    // are anchored to created_at; the client computes the countdown against the
    // server_now offset and refreshes on expiry so the fee state is re-read.
    // Best-effort: no active policy -> the block is simply omitted (enforcement
    // fails closed independently at the cancel/modify endpoints).
    try {
      const policy = await GracePolicyRepository.getActivePolicy();
      const createdMs = (booking as any).created_at ? new Date((booking as any).created_at).getTime() : NaN;
      if (Number.isFinite(createdMs)) {
        (booking as any).server_now = new Date().toISOString();
        (booking as any).grace = {
          free_cancel_until: new Date(createdMs + policy.free_cancel_minutes * 60000).toISOString(),
          cancel_fee: policy.cancel_fee,
          free_modify_until: new Date(createdMs + policy.free_modify_minutes * 60000).toISOString(),
          modify_fee: policy.modify_fee,
          policy_version: policy.policy_version,
        };
      }
    } catch (graceErr: any) {
      // Never fail the booking read over the grace block.
      console.warn('[getBookingById] grace block skipped:', graceErr?.message || graceErr);
    }

    // Number-masking privacy: an app party never sees the counterparty's real
    // number (calls go through the bridged click-to-call endpoint instead).
    // Admin retains full numbers for support.
    if (!isAdmin) {
      redactCounterpartyPhones(booking, isProvider ? 'customer' : 'provider');
    }

    res.json(booking);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get multiple bookings by IDs (Internal API)
// @route   POST /api/bookings/batch
// @access  Public (Internal)
export const getBookingsBatch = async (req: Request, res: Response): Promise<void> => {
  try {
    const { ids } = req.body;
    if (!ids || !Array.isArray(ids)) {
      res.status(400).json({ message: 'Please provide an array of ids' });
      return;
    }
    const idStrings = ids
      .map((id: any) => (typeof id === 'object' && id !== null ? (id._id || id.id || String(id)) : String(id)))
      .filter(Boolean);

    if (!idStrings.length) {
      res.json([]);
      return;
    }

    const db = getDb();
    // The reservation and the open payment attempt travel with the row so the
    // mapper can derive the same lifecycle state it derives everywhere else.
    const resBatch = await db.query(
      `SELECT b.*,
              sh.id AS slot_hold_id,
              sh.status AS slot_hold_status,
              sh.provider_id AS slot_hold_provider_id,
              sh.slot_date AS slot_hold_date,
              sh.slot AS slot_hold_slot,
              sh.expires_at AS slot_hold_expires_at,
              sh.released_at AS slot_hold_released_at,
              EXISTS (
                SELECT 1 FROM payment.payments pay
                WHERE pay.booking_id = b.id
                  AND pay.payment_status IN ('Created', 'Attempted', 'Authorized')
              ) AS payment_attempt_open
       FROM booking.bookings b
       LEFT JOIN booking.slot_holds sh
         ON sh.booking_id = b.id AND sh.status IN ('HELD', 'BOOKED')
       WHERE b.id::text = ANY($1::text[])
          OR b.legacy_mongo_id = ANY($1::text[])
          OR b.booking_id = ANY($1::text[])`,
      [idStrings]
    );

    res.json(resBatch.rows.map(mapBookingRow));
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get aggregated stats for a provider (Internal)
// @route   GET /api/bookings/provider/:providerId/stats
// @access  Internal
export const getProviderBookingStats = async (req: Request, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const resAgg = await db.query(
      `SELECT status,
              COUNT(*)::int AS count,
              COALESCE(SUM(COALESCE(provider_payout, payable_amount * 0.85)), 0)::numeric AS payout
       FROM booking.bookings
       WHERE (provider_id = public.try_uuid($1) OR provider_id = (SELECT id FROM auth.users WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 LIMIT 1))
         AND deleted_at IS NULL
       GROUP BY status`,
      [req.params.providerId]
    );

    let total_jobs = 0, completed_jobs = 0, earnings = 0;
    for (const row of resAgg.rows) {
      total_jobs += row.count;
      if (row.status === 'completed' || row.status === 'service_completed') {
        completed_jobs += row.count;
        earnings += parseFloat(row.payout || 0);
      }
    }

    res.json({ total_jobs, completed_jobs, earnings });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get aggregated stats for multiple providers (Internal)
// @route   POST /api/bookings/provider-stats-batch
// @access  Internal
export const getProviderBookingStatsBatch = async (req: Request, res: Response): Promise<void> => {
  try {
    const { providerIds } = req.body;
    if (!providerIds || !Array.isArray(providerIds) || providerIds.length === 0) {
      res.json({});
      return;
    }

    const db = getDb();
    const idStrings = providerIds.map(String);
    const resAgg = await db.query(
      `SELECT provider_id::text AS provider_id, status, COUNT(*)::int AS count
       FROM booking.bookings
       WHERE (provider_id::text = ANY($1::text[]) OR provider_id IN (SELECT id FROM auth.users WHERE legacy_mongo_id = ANY($1::text[])))
         AND deleted_at IS NULL
       GROUP BY provider_id, status`,
      [idStrings]
    );

    const result: Record<string, { total_jobs: number; completed_jobs: number }> = {};
    for (const row of resAgg.rows) {
      const pid = String(row.provider_id);
      if (!result[pid]) {
        result[pid] = { total_jobs: 0, completed_jobs: 0 };
      }
      result[pid].total_jobs += row.count;
      if (row.status === 'completed') {
        result[pid].completed_jobs += row.count;
      }
    }

    res.json(result);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get bookings for a specific user ID
// @route   GET /api/bookings/user/:userId
// @access  Private/Admin
export const getBookingsByUserId = async (req: Request, res: Response): Promise<void> => {
  try {
    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 20;

    const result = await BookingRepository.findBookings({
      userId: req.params.userId as string,
      page,
      limit,
    });

    res.json({ data: result.bookings, total: result.total, page, limit, pages: Math.ceil(result.total / limit) });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get bookings for a specific provider
// @route   GET /api/bookings/provider/:providerId
// @access  Private/Provider
export const getBookingsByProvider = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    // A role string alone is not scope: only an admin holding an ASSIGNED
    // sub-role may bypass the ownership check (F1).
    const isAdmin = (req.user?.role === 'admin' || req.user?.role === 'super_admin') && !!req.user?.admin_role;
    if (!isAdmin) {
      const provider = await getProviderByUserId(req.user?._id || '').catch(() => null);
      if (!provider || String((provider as any)._id) !== String(req.params.providerId)) {
        res.status(403).json({ message: 'Forbidden: Not authorized to view bookings for this provider' });
        return;
      }
    }

    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 20;

    const result = await BookingRepository.findBookings({
      providerId: req.params.providerId as string,
      page,
      limit,
    });

    res.json({ data: result.bookings, total: result.total, page, limit, pages: Math.ceil(result.total / limit) });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get booking activity timeline
// @route   GET /api/bookings/:id/activity
// @access  Private/Admin
export const getBookingActivity = async (req: Request, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const resActivities = await db.query(
      `SELECT * FROM booking.booking_activities
       WHERE booking_id::text = $1
          OR booking_id = (SELECT id FROM booking.bookings WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 OR booking_id = $1 LIMIT 1)
       ORDER BY created_at ASC`,
      [req.params.id]
    );

    res.json(resActivities.rows);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Pre-payment availability & capacity check
// @route   POST /api/bookings/check-availability
// @access  Public / Auth
export const checkAvailability = async (req: Request, res: Response): Promise<void> => {
  try {
    const { city, date, booking_time, subservice_id, address_id } = req.body;
    if (!city || !date || !booking_time) {
      res.status(400).json({ message: 'City, date, and booking_time are required' });
      return;
    }

    const targetDate = String(date);
    const targetTime = String(booking_time);
    const targetCity = String(city);

    // 1. Slot Capacity check
    const capacityDoc = await SlotCapacityRepository.findBySlot('00000000-0000-0000-0000-000000000000', new Date(targetDate), targetTime);
    const maxCapacity = capacityDoc?.maxCapacity ?? 40;
    const bookedCount = capacityDoc?.bookedCount ?? 0;

    const alternatives = [
      { time: '11:00 AM', label: '11:00 AM (Recommended)', date: targetDate },
      { time: '02:00 PM', label: '02:00 PM (Afternoon)', date: targetDate },
      { time: '05:00 PM', label: '05:00 PM (Evening)', date: targetDate }
    ];

    if (bookedCount >= maxCapacity) {
      res.status(200).json({
        available: false,
        reason: 'slot_full',
        message: 'No providers are available for your selected time. Please choose another available time slot.',
        booked_count: bookedCount,
        max_capacity: maxCapacity,
        suggested_slots: alternatives
      });
      return;
    }

    // 2. Pre-Fulfillment Provider Availability Check via provider-service
    if (subservice_id) {
      const PROVIDER_SERVICE_URL = process.env.PROVIDER_SERVICE_URL || 'http://127.0.0.1:5003';
      try {
        const provRes = await axios.get(`${PROVIDER_SERVICE_URL}/api/providers/check-availability`, {
          params: {
            subservice_id,
            location_name: targetCity,
            location_id: address_id,
            scheduled_at: targetDate,
            booking_time: targetTime
          },
          timeout: 4000
        });

        if (!provRes.data?.available) {
          res.status(200).json({
            available: false,
            reason: 'no_providers_available',
            message: 'No verified providers are available for your selected time in this area.',
            suggested_slots: alternatives
          });
          return;
        }
      } catch (err: any) {
        console.warn('[PRE-PAYMENT CHECK] Provider service check warning:', err.message);
      }
    }

    res.status(200).json({
      available: true,
      city: targetCity,
      date: targetDate,
      booking_time: targetTime,
      remaining_slots: maxCapacity - bookedCount
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get completed bookings for backfill reconciliation
// @route   GET /api/bookings/internal/completed-unsettled?since=ISO_DATE
// @access  Internal

/**
 * Explicit booking payment method -> settlement type. Unknown values return
 * null: the reconciliation must skip the booking instead of guessing a type,
 * because guessing 'online' pays a partner for money the platform never took.
 */
const settlementTypeOf = (paymentMethod: unknown): 'online' | 'cod' | 'provider_upi' | null => {
  switch (String(paymentMethod || '').trim().toLowerCase()) {
    case 'online':
    case 'prepaid':
      return 'online';
    case 'cod':
    case 'cash':
      return 'cod';
    case 'provider_upi':
      return 'provider_upi';
    default:
      return null;
  }
};

export const getCompletedUnsettledBookings = async (req: Request, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const since = req.query.since as string;
    let query = `
      SELECT b.id, b.booking_id, b.provider_id, b.payable_amount, b.payment_method,
             b.commission_percentage, b.variant_name, ss.subservice_name
      FROM booking.bookings b
      LEFT JOIN catalog.subservices ss ON ss.id = b.subservice_id
      WHERE b.status = 'completed' AND b.provider_id IS NOT NULL AND b.deleted_at IS NULL
    `;
    const values: any[] = [];

    if (since) {
      const sinceDate = new Date(since);
      if (!isNaN(sinceDate.getTime())) {
        values.push(sinceDate);
        query += ` AND b.updated_at >= $1`;
      }
    }

    const resBookings = await db.query(query, values);

    res.json(resBookings.rows.map((b: any) => ({
      booking_id: b.id,
      booking_display_id: b.booking_id,
      provider_id: b.provider_id,
      payable_amount: parseFloat(b.payable_amount || 0),
      payment_type: settlementTypeOf(b.payment_method),
      payment_method: b.payment_method,
      commission_percentage: parseFloat(b.commission_percentage || 15),
      service_name: b.subservice_name || b.variant_name || 'Home Service',
      variant_name: b.variant_name,
    })));
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

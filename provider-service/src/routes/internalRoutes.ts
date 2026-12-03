import { Router, Request, Response } from 'express';
import { emitToUser, emitTrackingEnded, emitBroadcast } from '../services/socketService';
import { getDb } from '../config/db';

const router = Router();

/**
 * Internal service-to-service endpoint.
 * Allows other microservices to push Socket.io events to a specific user room.
 *
 * POST /api/internal/emit
 * Headers: x-internal-service-key: <INTERNAL_SERVICE_KEY>
 * Body: { userId: string, event: string, data: object }
 */
router.post('/emit', (req: Request, res: Response): void => {
  const internalKey = process.env.INTERNAL_SERVICE_KEY;

  if (!internalKey) {
    res.status(503).json({ message: 'Service misconfigured: internal key not set' });
    return;
  }

  const providedKey = req.headers['x-internal-service-key'];
  if (!providedKey || providedKey !== internalKey) {
    res.status(403).json({ message: 'Forbidden: invalid or missing internal service key' });
    return;
  }

  const { userId, event, data } = req.body;

  if (!userId || !event) {
    res.status(400).json({ message: 'userId and event are required' });
    return;
  }

  emitToUser(userId.toString(), event, data || {});
  res.json({ success: true });
});

/**
 * Internal service-to-service endpoint.
 * Broadcasts an event to an audience room ('customers' | 'providers' | 'all').
 * Called by notification-service when a campaign / emergency alert is dispatched.
 *
 * POST /api/internal/emit-broadcast
 * Headers: x-internal-service-key: <INTERNAL_SERVICE_KEY>
 * Body: { channel: 'customers'|'providers'|'all', event: string, data: object }
 */
router.post('/emit-broadcast', (req: Request, res: Response): void => {
  const internalKey = process.env.INTERNAL_SERVICE_KEY;
  if (!internalKey) {
    res.status(503).json({ message: 'Service misconfigured: internal key not set' });
    return;
  }

  const providedKey = req.headers['x-internal-service-key'];
  if (!providedKey || providedKey !== internalKey) {
    res.status(403).json({ message: 'Forbidden: invalid or missing internal service key' });
    return;
  }

  const { channel, event, data } = req.body;
  if (!event) {
    res.status(400).json({ message: 'event is required' });
    return;
  }

  const normalizedChannel = channel === 'providers' || channel === 'customers' ? channel : 'all';
  const deliveredTo = emitBroadcast(normalizedChannel, event.toString(), data || {});

  // Sockets connected: 0 is a legitimate answer (nobody online) — report it so the
  // caller can distinguish "realtime skipped" from "realtime reached N devices".
  res.json({ success: true, channel: normalizedChannel, sockets: deliveredTo });
});

/**
 * Internal service-to-service endpoint.
 * Updates provider availability and busy status from booking lifecycle events.
 *
 * POST /api/internal/provider/status
 * Headers: x-internal-service-key: <INTERNAL_SERVICE_KEY>
 * Body: { providerId: string, isBusy?: boolean, availability_status?: string }
 */
router.post('/provider/status', async (req: Request, res: Response): Promise<void> => {
  const internalKey = process.env.INTERNAL_SERVICE_KEY;
  if (!internalKey || req.headers['x-internal-service-key'] !== internalKey) {
    res.status(403).json({ message: 'Forbidden: invalid or missing internal service key' });
    return;
  }

  const { providerId, isBusy, availability_status } = req.body;
  if (!providerId) {
    res.status(400).json({ message: 'providerId is required' });
    return;
  }

  try {
    const db = getDb();
    const setClauses: string[] = ['updated_at = NOW()'];
    const values: any[] = [providerId];

    if (typeof isBusy === 'boolean') {
      values.push(isBusy);
      setClauses.push(`is_busy = $${values.length}`);
    }
    if (availability_status) {
      values.push(availability_status);
      setClauses.push(`availability_status = $${values.length}`);
    }

    await db.query(
      `UPDATE provider.providers
       SET ${setClauses.join(', ')}
       WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1)`,
      values
    );

    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
});

/**
 * Internal service-to-service endpoint.
 * Cleans up booking tracking room and emits tracking_ended event when a job is completed or cancelled.
 *
 * POST /api/internal/booking/cleanup-tracking
 * Headers: x-internal-service-key: <INTERNAL_SERVICE_KEY>
 * Body: { booking_id: string }
 */
router.post('/booking/cleanup-tracking', (req: Request, res: Response): void => {
  const internalKey = process.env.INTERNAL_SERVICE_KEY;
  if (!internalKey || req.headers['x-internal-service-key'] !== internalKey) {
    res.status(403).json({ message: 'Forbidden: invalid or missing internal service key' });
    return;
  }

  const { booking_id } = req.body;
  if (booking_id) {
    emitTrackingEnded(booking_id.toString());
  }
  res.json({ success: true });
});

/**
 * Internal service-to-service endpoint.
 * Expires all pending job requests for a batch of booking IDs.
 *
 * POST /api/internal/job-requests/expire-batch
 * Headers: x-internal-service-key: <INTERNAL_SERVICE_KEY>
 * Body: { bookingIds: string[] }
 */
router.post('/job-requests/expire-batch', async (req: Request, res: Response): Promise<void> => {
  const internalKey = process.env.INTERNAL_SERVICE_KEY;
  if (!internalKey || req.headers['x-internal-service-key'] !== internalKey) {
    res.status(403).json({ message: 'Forbidden: invalid or missing internal service key' });
    return;
  }

  const { bookingIds } = req.body;
  if (!Array.isArray(bookingIds) || bookingIds.length === 0) {
    res.json({ expired: 0 });
    return;
  }

  try {
    const db = getDb();
    const result = await db.query(
      `UPDATE provider.job_requests
       SET status = 'expired', updated_at = NOW()
       WHERE booking_id = ANY($1) AND status = 'pending'`,
      [bookingIds]
    );

    res.json({ expired: result.rowCount || 0, providersReleased: 0 });
  } catch (err: any) {
    console.error('[INTERNAL] expire-batch error:', err.message);
    res.status(500).json({ message: err.message });
  }
});

/**
 * Internal service-to-service endpoint for stage-based lead refund on booking cancellation.
 *
 * POST /api/providers/internal/lead-refund
 */
router.post('/lead-refund', async (req: Request, res: Response): Promise<void> => {
  try {
    const internalKey = process.env.INTERNAL_SERVICE_KEY;
    const providedKey = req.headers['x-internal-service-key'];

    if (internalKey && providedKey !== internalKey) {
      res.status(403).json({ message: 'Forbidden: invalid or missing internal service key' });
      return;
    }

    const idempotencyKey = (req.headers['x-idempotency-key'] as string) || req.body.idempotency_key;
    const correlationId = (req.headers['x-correlation-id'] as string) || req.body.correlation_id;

    const { provider_id, booking_id, booking_stage, cancelled_by } = req.body;

    if (!provider_id || !booking_id || !booking_stage) {
      res.status(400).json({ message: 'provider_id, booking_id, and booking_stage are required' });
      return;
    }

    const { refundLead } = await import('../services/leadService');

    const result = await refundLead(
      provider_id,
      String(booking_id),
      booking_stage,
      cancelled_by || 'customer',
      correlationId,
      idempotencyKey
    );

    res.json({ success: true, result });
  } catch (error: any) {
    console.error('[INTERNAL LEAD REFUND ERROR]', error.message);
    res.status(500).json({ message: error.message });
  }
});

/**
 * Internal service-to-service endpoint.
 * Atomically processes a rating for a provider. Idempotent via review_id dedup.
 *
 * POST /api/internal/provider/submit-rating
 * Headers: x-internal-service-key: <INTERNAL_SERVICE_KEY>
 * Body: { providerId: string, rating: number, reviewId: string }
 */
router.post('/provider/submit-rating', async (req: Request, res: Response): Promise<void> => {
  const internalKey = process.env.INTERNAL_SERVICE_KEY;
  if (!internalKey || req.headers['x-internal-service-key'] !== internalKey) {
    res.status(403).json({ message: 'Forbidden: invalid or missing internal service key' });
    return;
  }

  const { providerId, rating, reviewId, bookingId } = req.body;
  if (!providerId || !reviewId || typeof rating !== 'number' || rating < 1 || rating > 5) {
    res.status(400).json({ message: 'providerId, reviewId, and rating (1-5) are required' });
    return;
  }

  try {
    const db = getDb();

    // rating_events.booking_id is NOT NULL and the dedupe key is
    // (provider_id, booking_id), so the caller must hand us the real booking.
    // Falling back to reviewId here used to silently violate the NOT NULL and
    // leave the event log empty while the accumulators still moved.
    const eventBookingId = bookingId || null;
    if (!eventBookingId) {
      res.status(400).json({ message: 'bookingId is required for rating events' });
      return;
    }

    // Idempotency: try to insert the rating event. If already exists, return success.
    try {
      await db.query(
        `INSERT INTO provider.rating_events (
           provider_id, booking_id, rating, processed
         ) VALUES (
           (SELECT id FROM provider.providers WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 OR user_id = public.try_uuid($1) LIMIT 1),
           (SELECT id FROM booking.bookings WHERE id = public.try_uuid($2) OR legacy_mongo_id = $2 OR booking_id = $2 LIMIT 1),
           $3, TRUE
         )`,
        [providerId, eventBookingId, rating]
      );
    } catch (dupErr: any) {
      if (dupErr.code === '23505') {
        res.json({ success: true, duplicate: true });
        return;
      }
      throw dupErr;
    }

    // Atomic update of provider accumulators and average rating
    const result = await db.query(
      `UPDATE provider.providers
       SET rating_sum = rating_sum + $2,
           rating_count = rating_count + 1,
           total_rated_jobs = total_rated_jobs + 1,
           average_rating = CASE 
             WHEN (rating_count + 1) >= 5 THEN ROUND(((rating_sum + $2) / (rating_count + 1))::numeric, 2)
             ELSE 4.50
           END,
           status = CASE 
             WHEN (rating_count + 1) >= 5 AND (((rating_sum + $2) / (rating_count + 1)) < 4.0) THEN 'blocked'
             ELSE status
           END,
           updated_at = NOW()
       WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1 OR user_id = public.try_uuid($1))
       RETURNING total_rated_jobs, average_rating, status`,
      [providerId, rating]
    );

    if (result.rows.length === 0) {
      res.status(404).json({ message: 'Provider not found' });
      return;
    }

    const row = result.rows[0];
    res.json({
      success: true,
      totalJobs: Number(row.total_rated_jobs),
      average_rating: Number(row.average_rating),
      status: row.status,
    });
  } catch (err: any) {
    console.error('[INTERNAL SUBMIT-RATING ERROR]', err.message);
    res.status(500).json({ message: err.message });
  }
});

/**
 * Internal service-to-service endpoint.
 * Recomputes a provider's rating accumulators from the authoritative review
 * rows instead of applying a delta. Called by booking-service after a review
 * is edited or deleted, so the stored aggregate cannot drift.
 *
 * POST /api/internal/provider/recompute-rating
 * Headers: x-internal-service-key: <INTERNAL_SERVICE_KEY>
 * Body: { providerId: string }  (provider doc id, legacy id, or auth user id)
 */
router.post('/provider/recompute-rating', async (req: Request, res: Response): Promise<void> => {
  const internalKey = process.env.INTERNAL_SERVICE_KEY;
  if (!internalKey || req.headers['x-internal-service-key'] !== internalKey) {
    res.status(403).json({ message: 'Forbidden: invalid or missing internal service key' });
    return;
  }

  const providerRef = req.body?.providerId || req.body?.providerUserId;
  if (!providerRef) {
    res.status(400).json({ message: 'providerId is required' });
    return;
  }

  try {
    const db = getDb();

    const targetRes = await db.query(
      `SELECT id, user_id FROM provider.providers
        WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 OR user_id = public.try_uuid($1)
        LIMIT 1`,
      [String(providerRef)]
    );
    const target = targetRes.rows[0];
    if (!target) {
      res.status(404).json({ message: 'Provider not found' });
      return;
    }

    // A deleted review must take its event with it. Left behind, the event
    // would make submit-rating treat a fresh review of the same booking as a
    // duplicate and never count it.
    await db.query(
      `DELETE FROM provider.rating_events e
        WHERE e.provider_id = $1::uuid
          AND NOT EXISTS (SELECT 1 FROM booking.reviews r WHERE r.booking_id = e.booking_id)`,
      [target.id]
    );

    // booking.reviews.provider_id has historically been written as either the
    // auth user id or the provider doc id, so both are accepted here.
    await db.query(
      `INSERT INTO provider.rating_events (provider_id, booking_id, rating, processed)
       SELECT $1::uuid, r.booking_id, r.rating, TRUE
         FROM booking.reviews r
        WHERE r.provider_id = $2::uuid OR r.provider_id = $3::uuid
       ON CONFLICT (provider_id, booking_id) DO UPDATE
         SET rating = EXCLUDED.rating, processed = TRUE`,
      [target.id, target.user_id, target.id]
    );

    const result = await db.query(
      `WITH agg AS (
         SELECT COUNT(*)::int                       AS rating_count,
                COALESCE(SUM(r.rating), 0)::int      AS rating_sum,
                COALESCE(AVG(r.rating), 0)::numeric  AS avg_rating
           FROM booking.reviews r
          WHERE r.provider_id = $2::uuid OR r.provider_id = $3::uuid
       )
       UPDATE provider.providers p
          SET rating_sum       = agg.rating_sum,
              rating_count     = agg.rating_count,
              total_rated_jobs = agg.rating_count,
              average_rating   = CASE WHEN agg.rating_count >= 5
                                      THEN ROUND(agg.avg_rating, 2)
                                      ELSE 4.50 END,
              -- Only ever tightened here: lifting a block is an admin call,
              -- not something a customer editing their review should do.
              status           = CASE WHEN agg.rating_count >= 5 AND agg.avg_rating < 4.0
                                      THEN 'blocked'
                                      ELSE p.status END,
              updated_at       = NOW()
         FROM agg
        WHERE p.id = $1::uuid
        RETURNING p.total_rated_jobs, p.average_rating, p.status`,
      [target.id, target.user_id, target.id]
    );

    const row = result.rows[0];
    res.json({
      success: true,
      totalJobs: Number(row.total_rated_jobs),
      average_rating: Number(row.average_rating),
      status: row.status,
    });
  } catch (err: any) {
    console.error('[INTERNAL RECOMPUTE-RATING ERROR]', err.message);
    res.status(500).json({ message: err.message });
  }
});

export default router;

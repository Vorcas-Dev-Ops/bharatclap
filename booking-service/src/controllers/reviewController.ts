import { Request, Response } from 'express';
import { ReviewRepository } from '../repositories/reviewRepository';
import { AuthRequest } from '../middleware/authMiddleware';
import { getDb } from '../config/db';
import { withTransaction } from '@bharatclap/shared';
import {
  getUsersBatch,
  getCatalogBatch,
  getProviderByUserId,
  recomputeProviderRating,
  sendAdminNotification,
  sendProviderNotification,
  getProvidersBatch
} from '../utils/internalApi';

// Only a finished job can be reviewed. Mirrors the completed statuses the rest
// of booking-service treats as terminal-success (dashboard, reports, masking).
const REVIEWABLE_STATUSES = ['completed', 'service_completed'];
const MAX_COMMENT_LENGTH = 1000;

const populateReviews = async (reviews: any[]) => {
  if (!reviews || reviews.length === 0) return [];

  const userIds    = [...new Set(reviews.map(r => r.user_id?.toString()).filter(Boolean))];
  const serviceIds = [...new Set(reviews.map(r => r.service_id?.toString()).filter(Boolean))];

  const [users, catalogData] = await Promise.all([
    getUsersBatch(userIds),
    getCatalogBatch([], serviceIds, [], [])
  ]);

  const userMap    = new Map(users.map((u: any) => [String(u._id), u]));
  const serviceMap = new Map(catalogData.services.map((s: any) => [String(s._id), s]));

  return reviews.map(r => ({
    ...r,
    user_id:    userMap.get(String(r.user_id))    || r.user_id,
    service_id: serviceMap.get(String(r.service_id)) || r.service_id
  }));
};

// @desc    Get reviews for a provider
// @route   GET /api/reviews/provider/:providerId
// @access  Public
export const getProviderReviews = async (req: Request, res: Response): Promise<void> => {
  try {
    // Public and unauthenticated, so the page size is clamped.
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 20));

    const db = getDb();
    const offset = (page - 1) * limit;
    // reviews.provider_id is the professional's auth user id (that is what
    // bookings.provider_id holds), but callers hold the provider profile id as
    // often as the user id, so both resolve to the same list.
    const resRev = await db.query(
      `SELECT * FROM booking.reviews
       WHERE provider_id = public.try_uuid($1)
          OR provider_id = (SELECT id FROM auth.users WHERE legacy_mongo_id = $1 LIMIT 1)
          OR provider_id = (SELECT user_id FROM provider.providers
                             WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 LIMIT 1)
       ORDER BY created_at DESC
       LIMIT $2 OFFSET $3`,
      [req.params.providerId, limit, offset]
    );

    const populated = await populateReviews(resRev.rows);
    res.json(populated);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Create a review
// @route   POST /api/reviews
// @access  Private (the customer who owns the completed booking)
export const createReview = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { booking_id, rating, comment } = req.body;
    const db = getDb();

    if (!booking_id) {
      res.status(400).json({ message: 'booking_id is required' });
      return;
    }

    const stars = Number(rating);
    if (!Number.isInteger(stars) || stars < 1 || stars > 5) {
      res.status(400).json({ message: 'Rating must be a whole number between 1 and 5' });
      return;
    }

    if (comment !== undefined && comment !== null && String(comment).length > MAX_COMMENT_LENGTH) {
      res.status(400).json({ message: `Review must be under ${MAX_COMMENT_LENGTH} characters` });
      return;
    }

    // The booking, not the request body, decides who is being reviewed and for
    // which service. A client-supplied provider_id could otherwise attach a
    // rating to somebody who never worked the job.
    const bookingRes = await db.query(
      `SELECT id, user_id, provider_id, subservice_id, status
         FROM booking.bookings
        WHERE id = public.try_uuid($1) OR booking_id = $1 OR legacy_mongo_id = $1
        LIMIT 1`,
      [String(booking_id)]
    );
    const booking = bookingRes.rows[0];

    if (!booking) {
      res.status(404).json({ message: 'Booking not found' });
      return;
    }

    // A role string alone is not scope: only an admin holding an ASSIGNED
    // sub-role may act on somebody else's booking.
    const isOwner = String(booking.user_id) === String(req.user?._id);
    const isAdmin = (req.user?.role === 'admin' || req.user?.role === 'super_admin') && !!req.user?.admin_role;
    if (!isOwner && !isAdmin) {
      res.status(403).json({ message: 'Not authorized to review this booking' });
      return;
    }

    if (!REVIEWABLE_STATUSES.includes(booking.status)) {
      res.status(400).json({ message: 'You can only review a job once it is completed' });
      return;
    }

    if (!booking.provider_id) {
      res.status(400).json({ message: 'No professional is assigned to this booking yet' });
      return;
    }

    const exists = await ReviewRepository.findByBookingId(String(booking.id));
    if (exists) {
      res.status(409).json({ message: 'You have already reviewed this booking', review: exists });
      return;
    }

    const providerId = String(booking.provider_id);
    const subserviceId = String(booking.subservice_id);

    // reviews.service_id is NOT NULL and bookings only carry the subservice, so
    // the parent service is resolved here rather than accepted from the client.
    const subRes = await db.query(
      `SELECT id, service_id FROM catalog.subservices
        WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 LIMIT 1`,
      [subserviceId]
    );
    if (!subRes.rows[0]?.service_id) {
      res.status(400).json({ message: 'The booked service could not be resolved for this booking' });
      return;
    }
    const serviceId = String(subRes.rows[0].service_id);
    const subserviceUuid = String(subRes.rows[0].id);

    const review = await withTransaction(db, async (client) => {
      const insRes = await client.query(
        `INSERT INTO booking.reviews (
           booking_id, user_id, provider_id, service_id, subservice_id, rating, comment
         ) VALUES (
           $1::uuid, $2::uuid,
           COALESCE((SELECT id FROM auth.users WHERE id = public.try_uuid($3) OR legacy_mongo_id = $3 LIMIT 1), $3::uuid),
           $4::uuid, $5::uuid, $6, $7
         ) RETURNING *`,
        [booking.id, req.user!._id, providerId, serviceId, subserviceUuid, stars, comment || null]
      );

      const revRow = insRes.rows[0];

      // rating_outbox carries the stars only; the comment lives on the review
      // row. provider_id is taken from the row just written so the two can
      // never disagree.
      await client.query(
        `INSERT INTO booking.rating_outbox (event_id, booking_id, provider_id, rating, status)
         VALUES ($1, $2, $3, $4, 'PENDING')
         ON CONFLICT (event_id) DO NOTHING`,
        [`rating_${revRow.id}`, booking.id, revRow.provider_id, stars]
      );

      await client.query(
        `UPDATE booking.bookings SET is_reviewed = TRUE WHERE id = $1`,
        [booking.id]
      );

      return revRow;
    });

    await sendAdminNotification(
      'New Service Review',
      `A new ${stars}-star review was submitted for a service booking.`,
      'status_update',
      { review_id: review.id, booking_id: String(booking.id), provider_id: providerId }
    );

    try {
      const providers = await getProvidersBatch([providerId]);
      const provider = providers.length > 0 ? providers[0] : null;
      if (provider && provider.user_id) {
        sendProviderNotification(
          provider.user_id.toString(),
          'New Review Received',
          `You have received a new ${stars}-star review for your service.`,
          'status_update',
          { review_id: review.id, booking_id: String(booking.id) }
        ).catch(() => {});
      }
    } catch (notifErr: any) {
      console.error('[NOTIFICATION] Failed to send review notification to provider:', notifErr.message);
    }

    res.status(201).json(review);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Edit the caller's own review
// @route   PUT /api/reviews/:id
// @access  Private
export const updateReview = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const revRes = await db.query(
      `SELECT * FROM booking.reviews WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1`,
      [req.params.id]
    );

    const review = revRes.rows[0];
    if (!review) {
      res.status(404).json({ message: 'Review not found' });
      return;
    }

    const isOwner = String(review.user_id) === String(req.user?._id);
    const isAdmin = (req.user?.role === 'admin' || req.user?.role === 'super_admin') && !!req.user?.admin_role;
    if (!isOwner && !isAdmin) {
      res.status(403).json({ message: 'Not authorized' });
      return;
    }

    const { rating, comment } = req.body;
    if (rating === undefined && comment === undefined) {
      res.status(400).json({ message: 'Nothing to update' });
      return;
    }

    let stars: number | null = null;
    if (rating !== undefined) {
      stars = Number(rating);
      if (!Number.isInteger(stars) || stars < 1 || stars > 5) {
        res.status(400).json({ message: 'Rating must be a whole number between 1 and 5' });
        return;
      }
    }

    // An absent comment keeps what is stored; an empty one clears it.
    const commentProvided = comment !== undefined;
    let nextComment: string | null = null;
    if (commentProvided) {
      if (comment !== null && String(comment).length > MAX_COMMENT_LENGTH) {
        res.status(400).json({ message: `Review must be under ${MAX_COMMENT_LENGTH} characters` });
        return;
      }
      nextComment = comment ? String(comment) : null;
    }

    // The provider's stored average is a running total; a rating change has to
    // be recomputed from the review rows rather than nudged.
    const updRes = await db.query(
      `UPDATE booking.reviews
          SET rating = COALESCE($2::int, rating),
              comment = CASE WHEN $4::boolean THEN $3::text ELSE comment END,
              updated_at = NOW()
        WHERE id = $1
        RETURNING *`,
      [review.id, stars, nextComment, commentProvided]
    );

    if (stars !== null) {
      // An event that has not been delivered yet must carry the new stars.
      await db.query(
        `UPDATE booking.rating_outbox SET rating = $2, updated_at = NOW()
          WHERE event_id = $1`,
        [`rating_${review.id}`, stars]
      );
      await recomputeProviderRating(String(review.provider_id));
    }

    res.json(updRes.rows[0]);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Delete a review
// @route   DELETE /api/reviews/:id
// @access  Private (the author, or an admin holding an assigned sub-role)
export const deleteReview = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const revRes = await db.query(
      `SELECT * FROM booking.reviews WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1`,
      [req.params.id]
    );

    const review = revRes.rows[0];
    if (!review) {
      res.status(404).json({ message: 'Review not found' });
      return;
    }

    const isOwner = String(review.user_id) === String(req.user?._id);
    const isAdmin = (req.user?.role === 'admin' || req.user?.role === 'super_admin') && !!req.user?.admin_role;
    if (!isOwner && !isAdmin) {
      res.status(403).json({ message: 'Not authorized' });
      return;
    }

    await withTransaction(db, async (client) => {
      await client.query(`DELETE FROM booking.reviews WHERE id = $1`, [review.id]);
      // The job becomes reviewable again, and the delivered outbox event must
      // not keep counting a rating that no longer exists.
      await client.query(`UPDATE booking.bookings SET is_reviewed = FALSE WHERE id = $1`, [review.booking_id]);
      await client.query(`DELETE FROM booking.rating_outbox WHERE event_id = $1`, [`rating_${review.id}`]);
    });

    await recomputeProviderRating(String(review.provider_id));
    res.json({ message: 'Review deleted' });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Reviews the signed-in customer has written
// @route   GET /api/reviews/submitted
// @access  Private
export const getMySubmittedReviews = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 20));
    const offset = (page - 1) * limit;

    const db = getDb();
    const revRes = await db.query(
      `SELECT * FROM booking.reviews
        WHERE user_id = public.try_uuid($1)
           OR user_id = (SELECT id FROM auth.users WHERE legacy_mongo_id = $1 LIMIT 1)
        ORDER BY created_at DESC
        LIMIT $2 OFFSET $3`,
      [String(req.user?._id), limit, offset]
    );

    const populated = await populateReviews(revRes.rows);
    res.json({ success: true, page, limit, reviews: populated, has_more: populated.length === limit });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get my reviews (Provider)
// @route   GET /api/reviews/my
// @access  Private/Provider
export const getMyReviews = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const provider = await getProviderByUserId(req.user!._id);
    if (!provider) {
      res.json([]);
      return;
    }
    const providerId = (provider as any)._id;

    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 20;
    const offset = (page - 1) * limit;

    const db = getDb();
    const revRes = await db.query(
      `SELECT * FROM booking.reviews
       WHERE provider_id = public.try_uuid($1) OR provider_id = (SELECT id FROM auth.users WHERE legacy_mongo_id = $1 LIMIT 1)
       ORDER BY created_at DESC
       LIMIT $2 OFFSET $3`,
      [String(providerId), limit, offset]
    );

    const populated = await populateReviews(revRes.rows);
    res.json(populated);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

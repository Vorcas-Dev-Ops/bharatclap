import { Response } from 'express';
import { AuthRequest } from '../../middleware/authMiddleware';
import { getDb } from '../../config/db';
import {
  createBookingSet,
  BookingCreationError,
} from '../../services/bookingCreationService';

// @desc    Create new booking
// @route   POST /api/bookings
// @access  Private
//
// Thin HTTP wrapper: parse/validate the request, then delegate all creation
// logic to the shared bookingCreationService. Every non-201 outcome surfaces
// as a BookingCreationError carrying the exact status + body to send.
export const createBooking = async (req: AuthRequest, res: Response): Promise<void> => {
  const {
    address,
    payment_method,
    coupon_code,
    payment_id,
    correlation_id,
    payment_attempt_id,
    schedule_token,
    preferred_date,
    preferred_start_time,
    scheduling_mode,
    quote_id
  } = req.body;

  const idempotencyKey = req.body.idempotencyKey || req.body.idempotency_key;

  try {
    const result = await createBookingSet({
      rawUserId: req.user?._id as string,
      address,
      payment_method,
      coupon_code,
      payment_id,
      correlation_id,
      payment_attempt_id,
      schedule_token,
      preferred_date,
      preferred_start_time,
      scheduling_mode,
      quote_id,
      idempotencyKey,
      appVersion: (req.headers['x-app-version'] as string) || undefined,
      platform: (req.headers['x-platform'] as string) || undefined,
    });

    res.status(201).json({
      message: 'Order and Bookings created successfully',
      order_id: result.groupBookingId,
      bookings: result.bookings,
    });
  } catch (error: any) {
    // Informational / validation outcomes carried verbatim from the service.
    if (error instanceof BookingCreationError) {
      res.status(error.status).json(error.payload);
      return;
    }

    if (error.message === 'QUOTE_CONCURRENTLY_CONSUMED' && req.body?.quote_id) {
      try {
        const retryRes = await getDb().query(
          `SELECT b.* FROM booking.bookings b
           JOIN booking.pricing_quotes pq ON pq.booking_id = b.id
           WHERE pq.quote_id = $1 LIMIT 1`,
          [req.body.quote_id]
        );
        if (retryRes.rowCount && retryRes.rowCount > 0) {
          res.status(200).json({
            success: true,
            message: 'Booking already confirmed',
            booking: retryRes.rows[0],
            is_retry: true
          });
          return;
        }
      } catch (retryErr: any) {
        console.error('[BOOKING RETRY LOOKUP ERROR]', retryErr);
      }
    }

    if (error.message === 'COUPON_GLOBAL_LIMIT_EXCEEDED') {
      res.status(400).json({ message: 'Coupon usage limit has been reached' });
      return;
    }
    if (error.message === 'COUPON_USER_LIMIT_EXCEEDED') {
      res.status(400).json({ message: 'You have reached the maximum usage limit for this coupon' });
      return;
    }

    console.error('[BOOKING CREATION ERROR]', error);
    res.status(500).json({ message: error.message || 'Failed to create booking' });
  }
};

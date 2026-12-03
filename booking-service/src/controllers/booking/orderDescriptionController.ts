import { Response } from 'express';
import { AuthRequest } from '../../middleware/authMiddleware';
import { getDb } from '../../config/db';
import { mapBookingRow } from '../../repositories/bookingRepository';
import { logBookingActivity } from '../../utils/activityLogger';

const MAX_DESCRIPTION_LENGTH = 1000;

/**
 * PUT /api/bookings/:id/order-description   body { description }
 *
 * Sets (or clears, with an empty description) the admin-authored order
 * description. The customer app booking details screen renders this text, so
 * the wording is owned by support/operations instead of being hard-coded in
 * the app. Only admins with bookings.update may call this.
 */
export const updateOrderDescription = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const adminUser = req.user!;
    const raw = req.body?.description ?? req.body?.order_description ?? null;
    const description = raw == null ? null : String(raw).trim();

    if (description !== null && description.length > MAX_DESCRIPTION_LENGTH) {
      res.status(400).json({ message: `Description cannot exceed ${MAX_DESCRIPTION_LENGTH} characters` });
      return;
    }

    // Empty string means "clear the description" so the app falls back to no card.
    const nextDescription = description ? description : null;

    const db = getDb();
    const result = await db.query(
      `UPDATE booking.bookings
       SET order_description = $2,
           order_description_updated_at = NOW(),
           order_description_updated_by = (
             SELECT id FROM auth.users WHERE id = public.try_uuid($3) OR legacy_mongo_id = $3 LIMIT 1
           ),
           version = version + 1,
           updated_at = NOW()
       WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1 OR booking_id = $1) AND deleted_at IS NULL
       RETURNING *`,
      [String(req.params.id), nextDescription, String(adminUser._id || '')]
    );

    if (result.rows.length === 0) {
      res.status(404).json({ message: 'Booking not found' });
      return;
    }

    const booking = mapBookingRow(result.rows[0]);

    await logBookingActivity(
      booking.id,
      nextDescription ? 'order_description_updated' : 'order_description_cleared',
      'admin',
      adminUser._id,
      { order_description: nextDescription }
    );

    res.json({
      success: true,
      message: nextDescription ? 'Order description updated' : 'Order description cleared',
      booking
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

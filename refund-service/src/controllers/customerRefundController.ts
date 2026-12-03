import { Response } from 'express';
import { sendSuccess } from '@bharatclap/shared';
import { AuthRequest } from '../middleware/authMiddleware';
import { RefundRepository } from '../repositories/refundRepository';

const pageNumber = (value: unknown, fallback: number): number => {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};

export const getMyBookingRefunds = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const customerId = req.user?._id;
    const bookingRef = String(req.params.bookingId || '').trim();
    if (!customerId) {
      res.status(401).json({ message: 'Not authorized' });
      return;
    }
    if (!bookingRef) {
      res.status(400).json({ message: 'A booking reference is required' });
      return;
    }

    const page = pageNumber(req.query.page, 1);
    const limit = Math.min(pageNumber(req.query.limit, 20), 100);
    const owned = await RefundRepository.bookingBelongsToCustomer(bookingRef, String(customerId));
    if (!owned) {
      // Do not reveal whether another customer's booking exists.
      res.status(404).json({ message: 'Booking not found' });
      return;
    }

    const result = await RefundRepository.findCustomerRefundsPage(
      bookingRef,
      String(customerId),
      limit,
      (page - 1) * limit
    );
    const refunds = result.refunds.map((row) => ({
      id: String(row.id),
      booking_id: String(row.booking_id),
      booking_reference: row.booking_reference,
      refund_amount: Number(row.refund_amount),
      refund_type: row.refund_type,
      currency: row.currency || 'INR',
      reason: row.reason,
      status: row.status,
      gateway_refund_id: row.gateway_refund_id,
      processed_at: row.processed_at,
      created_at: row.created_at,
      updated_at: row.updated_at,
    }));

    sendSuccess(res, 200, 'Booking refunds retrieved', {
      refunds,
      total: result.total,
      page,
      limit,
      pages: result.total === 0 ? 0 : Math.ceil(result.total / limit),
    });
  } catch (error: any) {
    console.error('[REFUND] Customer refund read failed:', error?.message || error);
    res.status(500).json({ message: 'Could not load refund status' });
  }
};

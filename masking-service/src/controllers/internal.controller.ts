import { Request, Response } from 'express';
import * as maskingService from '../services/masking.service';

/**
 * Internal session lifecycle — called by booking-service lifecycle hooks
 * (provider assignment opens a session; unassign/cancel/reject/expiry cancels
 * it). Protected by x-internal-service-key (shared internalAuth), never
 * exposed through the gateway to apps.
 */

export const openSession = async (req: Request, res: Response): Promise<void> => {
  try {
    const bookingId = String(req.body?.booking_id || '');
    if (!bookingId) {
      res.status(400).json({ success: false, message: 'booking_id is required' });
      return;
    }
    const { session, created } = await maskingService.openSession(bookingId);
    res.status(created ? 201 : 200).json({
      success: true,
      created,
      session: {
        id: session.id,
        booking_id: session.booking_id,
        status: session.status,
        virtual_number: session.virtual_number || null,
        valid_until: session.valid_until,
      },
    });
  } catch (err: any) {
    console.error(`[MASKING-INTERNAL] openSession error: ${err.message}`);
    const status = typeof err?.statusCode === 'number' ? err.statusCode : 500;
    res.status(status).json({ success: false, message: status === 500 ? 'Internal server error' : err.message });
  }
};

export const cancelSession = async (req: Request, res: Response): Promise<void> => {
  try {
    const bookingId = String(req.body?.booking_id || req.params?.bookingId || '');
    if (!bookingId) {
      res.status(400).json({ success: false, message: 'booking_id is required' });
      return;
    }
    const cancelled = await maskingService.cancelSession(bookingId);
    res.json({ success: true, bookingId, cancelled });
  } catch (err: any) {
    console.error(`[MASKING-INTERNAL] cancelSession error: ${err.message}`);
    res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

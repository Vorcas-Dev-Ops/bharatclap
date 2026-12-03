import { Request, Response } from 'express';
import { SlotHoldRepository } from '../../repositories/slotHoldRepository';
import { SlotHoldService } from '../../services/slotHoldService';
import { logBookingActivity } from '../../utils/activityLogger';

// @desc    List partner slot reservations for the admin console
// @route   GET /api/bookings/admin/slot-holds
// @access  Private/Admin (bookings.view)
export const listSlotHolds = async (req: Request, res: Response): Promise<void> => {
  try {
    const { status, provider_id, date, search, page, limit } = req.query as Record<string, string | undefined>;

    const [{ holds, total }, summary] = await Promise.all([
      SlotHoldRepository.list({
        status: status && status !== 'All' ? status : undefined,
        providerId: provider_id,
        slotDate: date,
        search,
        page: Number(page) || 1,
        limit: Number(limit) || 20,
      }),
      SlotHoldRepository.summary(),
    ]);

    const pageNum = Number(page) || 1;
    const limitNum = Number(limit) || 20;

    res.json({
      data: holds,
      total,
      page: pageNum,
      limit: limitNum,
      pages: Math.ceil(total / limitNum) || 1,
      summary,
      server_time: new Date().toISOString(),
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Force a live reservation back to the pool
// @route   POST /api/bookings/admin/slot-holds/:id/release
// @access  Private/Admin (bookings.assign)
export const releaseSlotHold = async (req: Request, res: Response): Promise<void> => {
  try {
    const hold = await SlotHoldRepository.findById(String(req.params.id));
    if (!hold) {
      res.status(404).json({ message: 'Slot hold not found' });
      return;
    }
    if (hold.status !== 'HELD') {
      res.status(409).json({ message: `Slot hold is already ${hold.status.toLowerCase()}` });
      return;
    }

    const reason = String((req.body?.reason || 'Released by admin')).slice(0, 240);
    const released = await SlotHoldService.releaseForBooking(hold.booking_id, `admin:${reason}`, (req as any).user?._id);

    if (!released) {
      res.status(409).json({ message: 'Slot hold could not be released — it may have expired already' });
      return;
    }

    res.json({ success: true, message: 'Slot hold released', hold: released });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Force a live reservation into a booked slot
// @route   POST /api/bookings/admin/slot-holds/:id/finalize
// @access  Private/Admin (bookings.update)
export const finalizeSlotHold = async (req: Request, res: Response): Promise<void> => {
  try {
    const hold = await SlotHoldRepository.findById(String(req.params.id));
    if (!hold) {
      res.status(404).json({ message: 'Slot hold not found' });
      return;
    }
    if (hold.status === 'BOOKED') {
      res.json({ success: true, message: 'Slot is already booked', hold });
      return;
    }
    if (hold.status !== 'HELD') {
      res.status(409).json({ message: `Slot hold is already ${hold.status.toLowerCase()}` });
      return;
    }

    const booked = await SlotHoldService.finalizeForBooking(hold.booking_id, (req as any).user?._id);
    if (!booked) {
      res.status(409).json({
        code: 'HOLD_EXPIRED',
        message: 'The reservation window has closed. Ask the customer to pay again to re-reserve the slot.'
      });
      return;
    }

    await logBookingActivity(hold.booking_id, 'slot_booked_by_admin', 'admin', (req as any).user?._id, {
      hold_id: hold.id,
      slot_date: hold.slot_date,
      slot: hold.slot,
    });

    res.json({ success: true, message: 'Slot booked', hold: booked });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

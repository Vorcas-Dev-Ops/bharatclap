import { Response } from 'express';
import { BookingRepository } from '../../repositories/bookingRepository';
import { AuthRequest } from '../../middleware/authMiddleware';
import { getDb } from '../../config/db';

/**
 * Customer bill read.
 *
 * The bill is a projection of what the server already stored — never a
 * re-computation. Two sources, both owned by booking-service:
 *
 *   booking.booking_financial_snapshots  the immutable, versioned money
 *                                        snapshot (base price, slot charge,
 *                                        surge, reschedule fee, platform fee
 *                                        and its GST split, discounts, the
 *                                        coupon code that was applied, total).
 *   booking.pricing_quotes               the signed quote's item lines, so the
 *                                        sheet can show what was actually
 *                                        ordered rather than one lump sum.
 *
 * Provider-side columns (commission_amount, provider_share, commission_pct,
 * cod_due_amount, provider_net_amount, PAN state) are deliberately not
 * selected: this response is readable by the customer.
 *
 * Mounted at GET /api/bookings/:id/bill, behind the same ownership rule as the
 * booking detail read.
 */

const SELECT_SNAPSHOT = `
  SELECT snapshot_version,
         base_price,
         slot_charge,
         surge,
         reschedule_fee,
         coupon_code,
         discount_amount,
         platform_fee,
         platform_fee_base,
         platform_fee_gst,
         platform_fee_rule_version,
         gst_amount,
         service_gst_rate_pct,
         service_gst_amount,
         tax_regime,
         customer_payable,
         currency,
         reason,
         created_at
    FROM booking.booking_financial_snapshots
   WHERE booking_id = $1::uuid
   ORDER BY snapshot_version DESC
   LIMIT 1`;

const num = (v: any): number => {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : 0;
};

const formatUtc = (value: any): string | null => {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

// @desc    Get the itemised bill for a booking
// @route   GET /api/bookings/:id/bill
// @access  Private (owner, assigned admin, or the assigned provider)
export const getBookingBill = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const booking = await BookingRepository.findById(req.params.id);
    if (!booking) {
      res.status(404).json({ message: 'Booking not found' });
      return;
    }

    const isOwner = String(booking.user_id) === String(req.user?._id);
    // A role string alone is not scope: only an admin holding an ASSIGNED
    // sub-role may bypass the ownership check, same as getBookingById.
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

    const db = getDb();
    const bookingUuid = String(booking.id);

    const [snapshotRes, quoteRes] = await Promise.all([
      db.query(SELECT_SNAPSHOT, [bookingUuid]),
      db.query(
        `SELECT pricing_breakdown
           FROM booking.pricing_quotes
          WHERE booking_id = $1::uuid
          LIMIT 1`,
        [bookingUuid],
      ),
    ]);

    const snapshot = snapshotRes.rows[0];

    if (!snapshot) {
      // Nothing was ever snapshotted for this booking. Say so instead of
      // showing a bill assembled from guesses.
      res.json({
        success: true,
        available: false,
        booking_id: booking.booking_id || booking.id,
        status: booking.status,
        payment_status: booking.payment_status,
        currency: booking.currency || 'INR',
        message: 'Bill details are not available for this booking yet',
      });
      return;
    }

    let breakdown: any = quoteRes.rows[0]?.pricing_breakdown;
    if (typeof breakdown === 'string') {
      try { breakdown = JSON.parse(breakdown); } catch { breakdown = null; }
    }

    const rawLines = Array.isArray(breakdown?.lines) ? breakdown.lines : [];
    const lines = rawLines
      .filter((l: any) => l && typeof l.label === 'string')
      .map((l: any) => ({
        label: l.label,
        amount: num(l.amount),
        source: l.source || undefined,
        ref_id: l.refId || undefined,
      }));

    res.json({
      success: true,
      available: true,
      booking_id: booking.booking_id || booking.id,
      status: booking.status,
      payment_status: booking.payment_status,
      refund_status: booking.refund_status,
      currency: snapshot.currency || booking.currency || 'INR',
      snapshot_version: Number(snapshot.snapshot_version) || 0,
      generated_at: formatUtc(snapshot.created_at),
      lines,
      totals: {
        base_price: num(snapshot.base_price),
        slot_charge: num(snapshot.slot_charge),
        surge: num(snapshot.surge),
        reschedule_fee: snapshot.reschedule_fee === null ? null : num(snapshot.reschedule_fee),
        platform_fee: num(snapshot.platform_fee),
        platform_fee_base: snapshot.platform_fee_base === null ? null : num(snapshot.platform_fee_base),
        platform_fee_gst: snapshot.platform_fee_gst === null ? null : num(snapshot.platform_fee_gst),
        gst_amount: num(snapshot.gst_amount),
        service_gst_amount: snapshot.service_gst_amount === null ? null : num(snapshot.service_gst_amount),
        service_gst_rate_pct: snapshot.service_gst_rate_pct === null ? null : num(snapshot.service_gst_rate_pct),
        discount_amount: num(snapshot.discount_amount),
        coupon_code: snapshot.coupon_code || null,
        customer_payable: num(snapshot.customer_payable),
      },
      tax_regime: snapshot.tax_regime || null,
      reason: snapshot.reason || null,
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

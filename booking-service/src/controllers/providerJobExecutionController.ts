import { Response, NextFunction } from 'express';
import { BookingRepository } from '../repositories/bookingRepository';
import { sendSuccess, sendError, ErrorCodes, NotFoundError, BusinessError } from '@bharatclap/shared';
import { getDb } from '../config/db';
import { AuthRequest } from '../middleware/authMiddleware';

function calculateHaversineDistanceMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371000;
  const dLat = (lat2 - lat1) * (Math.PI / 180);
  const dLon = (lon2 - lon1) * (Math.PI / 180);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * (Math.PI / 180)) * Math.cos(lat2 * (Math.PI / 180)) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

/** Arrival radius: the provider must be this close to the service address. */
const ARRIVAL_RADIUS_METERS = 100;

/** Statuses a booking can no longer leave — arrival must not resurrect them. */
const TERMINAL_STATUSES = ['cancelled', 'completed', 'expired', 'rejected', 'service_completed', 'refund_processing'];

/**
 * Resolve the customer's service location SERVER-SIDE from the booking's saved
 * address.
 *
 * The destination used to be read straight out of the request body, which made
 * the geofence self-referential: a caller could send the same pair of
 * coordinates twice and always land 0 m away. The destination is now taken from
 * the address the booking was actually created against.
 */
const resolveBookingDestination = async (addressId: string): Promise<{ lat: number; lng: number } | null> => {
  const db = getDb();
  const res = await db.query(
    `SELECT latitude, longitude
       FROM auth.addresses
      WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1)
        AND deleted_at IS NULL
      LIMIT 1`,
    [String(addressId)]
  );
  const row = res.rows[0];
  if (!row) return null;
  const lat = Number(row.latitude);
  const lng = Number(row.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  // (0,0) is the null island placeholder, not a real service location.
  if (lat === 0 && lng === 0) return null;
  return { lat, lng };
};

export const validateProviderArrival = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const id = req.params.id as string;
    // Only the provider's own live GPS is taken from the client. The customer
    // location is resolved from the booking (see resolveBookingDestination).
    const { providerLat, providerLng } = req.body;

    const booking = await BookingRepository.findById(id);
    if (!booking) {
      throw new NotFoundError('Booking record not found');
    }

    // ── Authorization ───────────────────────────────────────────────────────
    // Only the provider ASSIGNED to this booking may mark it arrived; an admin
    // may too. A role string alone is not scope: an admin also needs an
    // assigned sub-role (same rule as getBookingById).
    const role = String(req.user?.role || '').toLowerCase();
    const callerId = String(req.user?._id || '');
    const isAdmin = (role === 'admin' || role === 'super_admin') && !!req.user?.admin_role;
    const isAssignedProvider =
      role === 'provider' &&
      !!callerId &&
      !!booking.provider_id &&
      String(booking.provider_id) === callerId;

    if (!isAdmin && !isAssignedProvider) {
      sendError(
        res,
        403,
        'Not authorized: only the assigned provider can validate arrival for this booking',
        ErrorCodes.UNAUTHORIZED
      );
      return;
    }

    if (TERMINAL_STATUSES.includes(String(booking.status))) {
      sendError(
        res,
        409,
        `Arrival cannot be recorded: this booking is already ${booking.status}`,
        ErrorCodes.VALIDATION_ERROR
      );
      return;
    }

    const plat = Number(providerLat);
    const plng = Number(providerLng);
    if (!Number.isFinite(plat) || !Number.isFinite(plng) || plat < -90 || plat > 90 || plng < -180 || plng > 180) {
      throw new BusinessError('Provider GPS coordinates are required and must be valid', ErrorCodes.VALIDATION_ERROR);
    }

    const destination = await resolveBookingDestination(String(booking.address_id || ''));
    if (!destination) {
      // Fail closed: without a trusted destination the geofence cannot be
      // evaluated, so arrival is never granted on the client's word alone.
      sendError(
        res,
        422,
        'Arrival could not be validated: this booking has no resolvable service address',
        ErrorCodes.VALIDATION_ERROR
      );
      return;
    }

    const distanceMeters = calculateHaversineDistanceMeters(plat, plng, destination.lat, destination.lng);

    if (distanceMeters > ARRIVAL_RADIUS_METERS) {
      sendError(res, 400, `Arrival failed: You are ${Math.round(distanceMeters)} meters away. Arrival requires being within ${ARRIVAL_RADIUS_METERS} meters of the customer location.`, ErrorCodes.VALIDATION_ERROR);
      return;
    }

    const db = getDb();
    const now = new Date();
    // CAS on the status we read: a concurrent state change (e.g. a cancel)
    // must not be overwritten by the arrival write.
    const updateRes = await db.query(
      `UPDATE booking.bookings
       SET status = 'arrived',
           provider_arrival_time = $1,
           version = version + 1,
           updated_at = NOW()
       WHERE id = $2 AND status = $3
       RETURNING id`,
      [now, booking.id, booking.status]
    );
    if (updateRes.rowCount === 0) {
      sendError(
        res,
        409,
        'Booking changed while arrival was being validated; please retry',
        ErrorCodes.VALIDATION_ERROR
      );
      return;
    }

    sendSuccess(res, 200, `Arrival validated successfully (within ${ARRIVAL_RADIUS_METERS}m)`, {
      arrived: true,
      distanceMeters: Math.round(distanceMeters),
      bookingStatus: 'arrived',
      navigationUrl: `https://www.google.com/maps/dir/?api=1&destination=${destination.lat},${destination.lng}`
    });
  } catch (err) {
    next(err);
  }
};
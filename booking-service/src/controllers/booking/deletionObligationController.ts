import { Request, Response } from 'express';
import { getDb } from '../../config/db';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TERMINAL_STATUSES = [
  'completed',
  'cancelled',
  'rejected',
  'refund_processing',
  'refunded',
  'unassigned_timeout',
  'no_availability',
  'HIGH_DEMAND_TIMEOUT',
  'expired',
];

function validUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_REGEX.test(value);
}

/** Internal, authenticated obligation lookup used by auth-service deletion. */
export const getCustomerActiveBookingCount = async (req: Request, res: Response): Promise<void> => {
  const userId = String(req.query.userId || '');
  if (!validUuid(userId)) {
    res.status(400).json({ message: 'Valid userId is required' });
    return;
  }
  try {
    const result = await getDb().query(
      `SELECT COUNT(*)::int AS count
       FROM booking.bookings
       WHERE user_id = $1
         AND deleted_at IS NULL
         AND (
           status NOT IN (${TERMINAL_STATUSES.map((_, i) => `$${i + 2}`).join(', ')})
           OR (status = 'completed' AND COALESCE(payment_status, '') NOT IN ('paid', 'refunded'))
         )`,
      [userId, ...TERMINAL_STATUSES]
    );
    res.json({ count: result.rows[0]?.count || 0 });
  } catch (error: any) {
    console.error('[DELETION OBLIGATION] customer active count failed:', error?.message || error);
    res.status(500).json({ message: 'Active booking lookup failed' });
  }
};

export const getProviderActiveBookingCount = async (req: Request, res: Response): Promise<void> => {
  const providerUserId = String(req.query.providerId || '');
  if (!validUuid(providerUserId)) {
    res.status(400).json({ message: 'Valid providerId is required' });
    return;
  }
  try {
    const result = await getDb().query(
      `SELECT COUNT(*)::int AS count
       FROM booking.bookings
       WHERE provider_id = $1
         AND deleted_at IS NULL
         AND status NOT IN (${TERMINAL_STATUSES.map((_, i) => `$${i + 2}`).join(', ')})`,
      [providerUserId, ...TERMINAL_STATUSES]
    );
    res.json({ count: result.rows[0]?.count || 0 });
  } catch (error: any) {
    console.error('[DELETION OBLIGATION] provider active count failed:', error?.message || error);
    res.status(500).json({ message: 'Active provider job lookup failed' });
  }
};

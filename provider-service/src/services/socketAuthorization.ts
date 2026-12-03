import jwt, { type JwtPayload } from 'jsonwebtoken';
import { roleAllows } from '@bharatclap/shared';

export interface SocketPrincipal {
  _id: string;
  role: string;
  admin_role?: string;
  name?: string;
}

export interface SocketBookingQuery {
  query(sql: string, params?: any[]): Promise<{ rows?: any[] }>;
}

const BOOKING_ADMIN_ROLES = new Set(['super_admin', 'operations_admin', 'support_admin']);

export function authenticateSocketToken(token: unknown, secret: string | undefined): SocketPrincipal {
  if (typeof secret !== 'string' || !secret.trim()) {
    throw new Error('JWT_SECRET is not configured');
  }
  if (typeof token !== 'string' || !token.trim()) {
    throw new Error('Authentication token is required');
  }

  const decoded = jwt.verify(token, secret, { algorithms: ['HS256'] }) as JwtPayload;
  const id = decoded.id ?? decoded._id;
  const role = decoded.role;
  if (typeof id !== 'string' || !id.trim() || typeof role !== 'string' || !role.trim()) {
    throw new Error('Token is missing an authenticated identity');
  }

  return {
    _id: id,
    role,
    admin_role: typeof decoded.admin_role === 'string' ? decoded.admin_role : undefined,
    name: typeof decoded.name === 'string' ? decoded.name : undefined,
  };
}

export function bookingIdFromRoom(room: unknown): string | null {
  if (typeof room !== 'string' || !room.startsWith('booking:')) return null;
  const bookingId = room.slice('booking:'.length).trim();
  return /^[A-Za-z0-9_-]{1,128}$/.test(bookingId) ? bookingId : null;
}

export function canAccessAdminTracking(user: SocketPrincipal | undefined): boolean {
  if (!user?._id || user.role.toLowerCase() !== 'admin') return false;
  return roleAllows(user.admin_role, 'bookings', 'update');
}

export async function canAccessBookingRoom(
  user: SocketPrincipal | undefined,
  bookingId: string,
  db: SocketBookingQuery
): Promise<boolean> {
  if (!user?._id) return false;

  const role = user.role.toLowerCase();
  const adminRole = (user.admin_role || '').toLowerCase();
  const isScopedAdmin = role === 'admin' && BOOKING_ADMIN_ROLES.has(adminRole);
  const result = await db.query(
    `SELECT 1 AS allowed
       FROM booking.bookings b
      WHERE b.deleted_at IS NULL
        AND (b.id::text = $1 OR b.legacy_mongo_id = $1 OR b.booking_id = $1)
        AND (b.user_id::text = $2 OR b.provider_id::text = $2 OR $3::boolean)
      LIMIT 1`,
    [bookingId, user._id, isScopedAdmin]
  );
  return (result.rows?.length || 0) > 0;
}

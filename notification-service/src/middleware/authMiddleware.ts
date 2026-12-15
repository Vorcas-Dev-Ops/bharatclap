import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { Request, Response, NextFunction } from 'express';
import { getUserAuthState } from '../utils/internalApi';
import {
  getInternalServiceKey,
  hasAdminPermission as hasCanonicalAdminPermission,
  isGenericAdminRole,
  type RecipientType,
} from '@bharatclap/shared';

export interface AuthRequest extends Request {
  user?: {
    _id: string;
    role: string;
    admin_role?: string;
    // Per-admin grants. They may only NARROW the role ceiling, so they have to
    // travel with the identity into the permission check.
    permissions?: string[];
    name?: string;
    email?: string;
  };
}

export const protect = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  let token;

  if (
    req.headers.authorization &&
    req.headers.authorization.startsWith('Bearer')
  ) {
    try {
      token = req.headers.authorization.split(' ')[1];

      const secret = process.env.JWT_SECRET;
      if (!secret) {
        console.error('[AUTH] JWT_SECRET environment variable is not set');
        res.status(500).json({ message: 'Server misconfigured: auth secret not set' });
        return;
      }
      const decoded = jwt.verify(token, secret, { algorithms: ['HS256'] }) as { id: string; token_version?: number };

      const user = await getUserAuthState(decoded.id);
      
      if (!user) {
        res.status(401).json({ message: 'Not authorized, user not found' });
        return;
      }

      if (user.isDeleted || (user.status && String(user.status).toLowerCase() !== 'active')) {
        res.status(403).json({ code: 'ACCOUNT_BLOCKED', message: 'Account is suspended or has been deleted.' });
        return;
      }
      const liveVersion = Number(user.token_version ?? user.tokenVersion ?? 0);
      if (Number(decoded.token_version ?? 0) !== liveVersion) {
        res.status(401).json({ code: 'TOKEN_VERSION_INVALID', message: 'Session invalidated: logged out or token version changed' });
        return;
      }
      
      req.user = {
        _id: String(user._id || user.id),
        role: user.role,
        admin_role: user.admin_role || undefined,
        // Audit fields: campaign.created_by used to be the literal 'Admin'
        // because name/email were never forwarded from auth-service.
        name: (user as any).name ? String((user as any).name) : undefined,
        email: (user as any).email ? String((user as any).email) : undefined,
        permissions: Array.isArray((user as any).permissions) ? (user as any).permissions : [],
      };
      
      return next();
    } catch (error) {
      console.error(error);
      res.status(401).json({ message: 'Not authorized, token failed' });
      return;
    }
  }

  if (!token) {
    res.status(401).json({ message: 'Not authorized, no token' });
    return;
  }
};

export const admin = (req: AuthRequest, res: Response, next: NextFunction): void => {
  const role = (req.user?.role || '').toLowerCase();
  // Role alone is not authorization: the account must also carry an assigned
  // sub-role, otherwise no matrix row applies and every downstream gate denies.
  if (req.user && (role === 'admin' || role === 'super_admin') && req.user.admin_role) {
    next();
  } else {
    res.status(403).json({ message: 'Not authorized as an admin' });
  }
};

/**
 * Granular admin guard — ceiling AND grant, resolved from the canonical
 * matrix in @bharatclap/shared. The coarse `admin` middleware above only
 * proves "this is an admin principal with SOME sub-role"; it cannot say which
 * sub-role, so it cannot decide who may run a notification campaign.
 */
export const checkPermission = (resource: string, action: string) => {
  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ message: 'Not authenticated' });
      return;
    }

    const userRole = (req.user.role || '').toLowerCase();
    if (userRole !== 'admin' && userRole !== 'super_admin') {
      res.status(403).json({ message: 'Not authorized as an admin' });
      return;
    }

    if (hasCanonicalAdminPermission(
      { admin_role: req.user.admin_role, permissions: req.user.permissions },
      resource,
      action
    )) {
      return next();
    }

    res.status(403).json({ message: `Forbidden: Insufficient permissions for ${action} on ${resource}` });
  };
};

/**
 * Accepts EITHER a valid internal service key OR an authenticated admin.
 * Used by POST /api/notifications, which used to be completely unauthenticated
 * (any anonymous caller could write a fan-out row for every user on the platform).
 */
export const internalOrAdmin = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
): Promise<void> => {
  const provided = req.headers['x-internal-service-key'];
  if (provided && typeof provided === 'string') {
    try {
      // Constant-time compare, same source of truth as the rest of the platform.
      const expected = getInternalServiceKey();
      const a = Buffer.from(provided);
      const b = Buffer.from(expected);
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
        return next();
      }
    } catch (err: any) {
      console.error('[AUTH] internalOrAdmin key check failed:', err.message);
    }
  }

  // Fall back to admin JWT verification (protect -> admin).
  return protect(req, res, () => admin(req, res, next));
};

/** Maps an authenticated principal to the notification recipient_type vocabulary. */
export const roleToRecipientType = (role?: string): RecipientType => {
  if (role === 'provider') return 'provider';
  if (isGenericAdminRole(role)) return 'admin';
  return 'customer';
};

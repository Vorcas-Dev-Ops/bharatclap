import jwt from 'jsonwebtoken';
import { Request, Response, NextFunction } from 'express';
import { getUserAuthState } from '../utils/internalApi';
import {
  hasAdminPermission as hasCanonicalAdminPermission,
} from '@bharatclap/shared';

export interface AuthRequest<
  P = Record<string, string>,
  ResBody = any,
  ReqBody = any,
  ReqQuery = any
> extends Request<P, ResBody, ReqBody, ReqQuery> {
  user?: {
    _id: string;
    role: string;
    admin_role?: 'super_admin' | 'operations_admin' | 'support_admin' | 'finance_admin';
    permissions?: string[];
    name?: string;
    profile_image?: string;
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
      if (!process.env.INTERNAL_SERVICE_KEY) {
        console.error('[AUTH] INTERNAL_SERVICE_KEY environment variable is not set');
        res.status(500).json({ message: 'Server misconfigured: internal service key not set' });
        return;
      }
      // Algorithm pinned to HS256 to match the token issuer (auth-service).
      const decoded = jwt.verify(token, secret, { algorithms: ['HS256'] }) as {
        id: string;
        token_version?: number;
      };

      // Live auth state comes from the INTERNAL endpoint. The public profile
      // endpoint strips token_version / admin_role / permissions, so reading
      // it here compared every claim against 0 and turned any session that had
      // ever been invalidated into a permanent 401.
      const user = await getUserAuthState(decoded.id);

      if (!user) {
        res.status(401).json({ message: 'Not authorized, user not found' });
        return;
      }

      // Revocation: a deleted or non-active account, or a stale token_version
      // (logout / handover / role change), is refused here instead of being
      // trusted for up to the token lifetime.
      if (user.isDeleted || user.deleted_at) {
        res.status(403).json({ code: 'ACCOUNT_DELETED', message: 'Account has been deleted.' });
        return;
      }
      if (user.status && String(user.status).toLowerCase() !== 'active') {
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
        // Live record only — never synthesise a sub-role from the token claim.
        admin_role: user.admin_role || undefined,
        permissions: user.permissions || [],
        name: user.name,
        profile_image: user.profile_image
      };

      return next();
    } catch (error: any) {
      if (error.name === 'TokenExpiredError') {
        res.status(401).json({ message: 'Not authorized, token expired' });
      } else {
        console.error('[AUTH] Token verification failed:', error.message);
        res.status(401).json({ message: 'Not authorized, token failed' });
      }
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
 * matrix in @bharatclap/shared (the same one booking / provider / payment /
 * refund use). The coarse `admin` middleware above only proves "this is an
 * admin principal with SOME sub-role"; it does not say WHICH sub-role, so it
 * cannot decide whether this principal may edit the catalog.
 *
 * `admin` is intentionally kept in front of this on every route: the matrix
 * lookup is keyed on an assigned sub-role, so an admin without one has no
 * scope at all and is denied here rather than escalated.
 */
export const checkPermission = (resource: string, action: string) => {
  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ message: 'Not authenticated' });
      return;
    }

    // Only admin principals are authorised here. Every admin access token
    // carries role==='admin' and is scoped further by admin_role — without an
    // admin_role there is no scope, so the request is denied (never escalated
    // to super_admin).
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

import { Request, Response, NextFunction } from 'express';
import axios from 'axios';
import jwt from 'jsonwebtoken';
import { getCache, setCache } from '../config/redis';
import {
  getInternalServiceKey,
  PERMISSION_MATRIX as CANONICAL_PERMISSION_MATRIX,
  hasAdminPermission as hasCanonicalAdminPermission,
} from '@bharatclap/shared';


export interface AuthRequest<
  P = Record<string, string>,
  ResBody = any,
  ReqBody = any,
  ReqQuery = any,
  LocalsObj extends Record<string, any> = Record<string, any>
> extends Request<P, ResBody, ReqBody, ReqQuery, LocalsObj> {
  user?: {
    _id: string;
    role: string;
    admin_role?: 'super_admin' | 'operations_admin' | 'support_admin' | 'finance_admin';
    permissions?: string[];
    name?: string;
    profile_image?: string;
    status?: string;
    token_version?: number;
    subject_type?: string;
  };
}

/**
 * Re-exported for callers that still import the matrix from this module.
 * The definition itself lives in @bharatclap/shared so booking, provider,
 * payment and auth cannot drift apart again.
 */
export const PERMISSION_MATRIX = CANONICAL_PERMISSION_MATRIX;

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

    if (hasCanonicalAdminPermission({ admin_role: req.user.admin_role, permissions: req.user.permissions }, resource, action)) {
      return next();
    }

    res.status(403).json({ message: `Forbidden: Insufficient permissions for ${action} on ${resource}` });
  };
};

/**
 * Pure, reusable admin permission check (no Express plumbing) so controllers can
 * gate a SECONDARY, privileged action mid-handler — e.g. an eligibility
 * "override" needs bookings.assign_override, which only super_admin has.
 *
 * Fails closed: no admin_role means no scope. The role matrix is a ceiling and
 * the per-admin permissions list may only narrow it.
 */
export function hasAdminPermission(
  user: { role?: string; admin_role?: string; permissions?: string[] } | undefined | null,
  resource: string,
  action: string
): boolean {
  if (!user) return false;
  return hasCanonicalAdminPermission(
    { admin_role: user.admin_role, permissions: user.permissions },
    resource,
    action
  );
}

const AUTH_SERVICE_URL = process.env.AUTH_SERVICE_URL || 'http://127.0.0.1:5001';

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
        throw new Error('JWT_SECRET is not defined');
      }

      // Verify token locally — algorithm pinned to HS256 to match the issuer
      const decoded = jwt.verify(token, secret, { algorithms: ['HS256'] }) as {
        id: string;
        role?: string;
        subject_type?: string;
        token_version?: number;
      };

      // Try fetching user from cache
      const cacheKey = `user:profile:${decoded.id}`;
      let user: any = null;
      const cached = await getCache(cacheKey);

      if (cached) {
        user = JSON.parse(cached);
      } else {
        // Fallback to auth-service
        const response = await axios.get(`${AUTH_SERVICE_URL}/api/users/me`, {
          headers: {
            Authorization: `Bearer ${token}`,
            'x-internal-service-key': getInternalServiceKey()
          }
        });

        user = response.data;
        if (user) {
          // 15s, not 300s: a blocked admin or a bumped token_version must stop
          // working within seconds, not after the admin access-token lifetime.
          await setCache(cacheKey, user, 15);
        }
      }
      
      if (!user) {
        res.status(401).json({ message: 'Not authorized, user not found' });
        return;
      }

      // Revocation: mirror auth-service protect. A deleted or non-active
      // account, or a stale token_version (logout / handover / role change),
      // is refused here instead of being trusted for up to 7 days.
      if (user.deleted_at || user.isDeleted) {
        res.status(403).json({ code: 'ACCOUNT_DELETED', message: 'Account has been deleted. Please contact support.' });
        return;
      }
      if (user.status && String(user.status).toLowerCase() !== 'active') {
        res.status(403).json({ code: 'ACCOUNT_BLOCKED', message: 'Account is suspended or has been deleted. Please contact support.' });
        return;
      }
      const liveVersion = user.token_version ?? user.tokenVersion ?? 0;
      if ((decoded.token_version ?? 0) !== liveVersion) {
        res.status(401).json({ code: 'TOKEN_VERSION_INVALID', message: 'Session invalidated: logged out or token version changed' });
        return;
      }
      
      req.user = {
        _id: String(user._id || user.id),
        role: user.role,
        admin_role: (user.admin_role || undefined) as
          | 'super_admin'
          | 'operations_admin'
          | 'support_admin'
          | 'finance_admin'
          | undefined,
        permissions: user.permissions || [],
        name: user.name,
        profile_image: user.profile_image,
        status: user.status,
        token_version: liveVersion,
        subject_type: decoded.subject_type || (user.role === 'admin' ? 'admin' : undefined),
      };
      
      return next();
    } catch (error: any) {
      if (error.name === 'TokenExpiredError') {
        res.status(401).json({ message: 'Not authorized, token expired' });
        return;
      }
      const status = error?.response?.status || 401;
      const message = error?.response?.data?.message || 'Not authorized, token failed';
      // Suppress expected expiry noise — client will refresh automatically
      if (message !== 'Not authorized, token expired') {
        console.error('Auth middleware error:', error.message);
      }
      res.status(status).json({ message });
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
  // sub-role, otherwise no matrix row applies and everything downstream denies.
  if (req.user && (role === 'admin' || role === 'super_admin') && req.user.admin_role) {
    next();
  } else {
    res.status(403).json({ message: 'Not authorized as an admin' });
  }
};

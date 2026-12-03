import { Request, Response, NextFunction } from 'express';
import axios from 'axios';
import jwt from 'jsonwebtoken';
import { getInternalServiceKey } from '@bharatclap/shared';
import redis from '../config/redis';

export interface AuthRequest extends Request {
  user?: {
    _id: string;
    role: string;
    admin_role?: string;
    name?: string;
  };
}

const AUTH_SERVICE_URL = process.env.AUTH_SERVICE_URL || 'http://127.0.0.1:5001';

/**
 * Mirrors booking-service protect: verify the JWT locally, then re-check the
 * live account state (deleted / suspended / token_version) against
 * auth-service with a short Redis cache so a blocked user stops working
 * within seconds rather than at token expiry.
 */
export const protect = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  if (!(req.headers.authorization && req.headers.authorization.startsWith('Bearer'))) {
    res.status(401).json({ message: 'Not authorized, no token' });
    return;
  }

  try {
    const token = req.headers.authorization!.split(' ')[1];

    const secret = process.env.JWT_SECRET;
    if (!secret) {
      console.error('[MASKING-AUTH] JWT_SECRET environment variable is not set');
      res.status(500).json({ message: 'Server misconfigured: auth secret not set' });
      return;
    }
    const decoded = jwt.verify(token, secret) as {
      id: string;
      role?: string;
      token_version?: number;
    };

    const cacheKey = `user:profile:${decoded.id}`;
    let user: any = null;
    const cached = await redis.get(cacheKey).catch(() => null);
    if (cached) {
      user = JSON.parse(cached);
    } else {
      const response = await axios.get(`${AUTH_SERVICE_URL}/api/users/me`, {
        headers: {
          Authorization: `Bearer ${token}`,
          'x-internal-service-key': getInternalServiceKey(),
        },
        timeout: 4000,
      });
      user = response.data;
      if (user) {
        // 15s, not 300s: a blocked account or a bumped token_version must stop
        // working within seconds, not after the access-token lifetime.
        await redis.set(cacheKey, JSON.stringify(user), 'EX', 15).catch(() => {});
      }
    }

    if (!user) {
      res.status(401).json({ message: 'Not authorized, user not found' });
      return;
    }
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
      admin_role: user.admin_role || undefined,
      name: user.name,
    };
    return next();
  } catch (error: any) {
    if (error.name === 'TokenExpiredError') {
      res.status(401).json({ message: 'Not authorized, token expired' });
      return;
    }
    const status = error?.response?.status || 401;
    const message = error?.response?.data?.message || 'Not authorized, token failed';
    if (message !== 'Not authorized, token expired') {
      console.error('[MASKING-AUTH] protect error:', error.message);
    }
    res.status(status).json({ message });
  }
};

/**
 * Masking administration is run by support/operations staff too, not just
 * 'admin'/'super_admin' — mirrors the gateway's ADMIN_ROLES list.
 */
const ADMIN_MASKING_ROLES = ['admin', 'super_admin', 'operations_admin', 'support_admin'];
export const maskingAdmin = (req: AuthRequest, res: Response, next: NextFunction): void => {
  const role = (req.user?.role || '').toLowerCase();
  if (req.user && ADMIN_MASKING_ROLES.includes(role)) {
    return next();
  }
  res.status(403).json({ success: false, message: 'Not authorized for masking administration' });
};

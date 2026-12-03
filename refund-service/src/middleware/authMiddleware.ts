import crypto from 'crypto';
import { Request, Response, NextFunction } from 'express';
import {
  PERMISSION_MATRIX as CANONICAL_PERMISSION_MATRIX,
  hasAdminPermission as hasCanonicalAdminPermission,
} from '@bharatclap/shared';
import { getUserAuthState } from '../utils/internalApi';

/**
 * Admin authorization for refund-service (F3 / A3).
 *
 * Two escalation paths used to live here:
 *   - `admin_role: decoded.admin_role || 'super_admin'` invented a super admin
 *     out of *every* admin token, because `generateToken` never writes
 *     `admin_role` into the payload — the fallback was the only branch ever
 *     taken.
 *   - `role: decoded.role || 'customer'` silently downgraded a role-less token
 *     instead of failing.
 *
 * The token is now only proof of identity. The sub-role, the live status and
 * the token version are read from auth-service on every request, and the
 * permission decision comes from the canonical matrix in
 * `@bharatclap/shared`.
 */
export interface AuthRequest extends Request {
  user?: {
    _id: string;
    role: string;
    admin_role?: 'super_admin' | 'operations_admin' | 'support_admin' | 'finance_admin';
    permissions?: string[];
    status?: string;
    token_version?: number;
  };
}

export const PERMISSION_MATRIX = CANONICAL_PERMISSION_MATRIX;

function verifyJwtHs256(token: string, secret: string): any {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, signatureB64] = parts;

  // Pin the algorithm. Without this a token could carry an unexpected `alg`
  // and steer the verifier away from HS256.
  try {
    const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
    if (!header || header.alg !== 'HS256') return null;
  } catch {
    return null;
  }

  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(`${headerB64}.${payloadB64}`)
    .digest('base64url');

  const sigBuf = Buffer.from(signatureB64, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }

  try {
    const payloadJson = Buffer.from(payloadB64, 'base64url').toString('utf8');
    const payload = JSON.parse(payloadJson);
    if (payload.exp && Date.now() >= payload.exp * 1000) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

export const protect = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  const header = req.headers.authorization;

  if (!header || !header.startsWith('Bearer')) {
    res.status(401).json({ message: 'Not authorized, no token provided' });
    return;
  }

  try {
    const token = header.split(' ')[1];
    const secret = process.env.JWT_SECRET;
    if (!secret) {
      res.status(500).json({ message: 'Server configuration error: JWT_SECRET not configured' });
      return;
    }

    const decoded = verifyJwtHs256(token, secret);
    if (!decoded) {
      res.status(401).json({ message: 'Not authorized, invalid or expired token' });
      return;
    }

    const userId = decoded.id || decoded._id;
    if (!userId) {
      res.status(401).json({ message: 'Not authorized, invalid token payload' });
      return;
    }

    // Live lookup: a logout, a block, a role change or a soft delete must take
    // effect immediately rather than at token expiry.
    const live = await getUserAuthState(String(userId));
    if (!live) {
      res.status(401).json({ message: 'Not authorized, account could not be verified' });
      return;
    }

    if (live.isDeleted) {
      res.status(403).json({ message: 'Account no longer exists', code: 'ACCOUNT_DELETED' });
      return;
    }

    if (live.status && String(live.status).toLowerCase() !== 'active') {
      res.status(403).json({ message: 'Account is not active', code: 'ACCOUNT_BLOCKED' });
      return;
    }

    const tokenVersion = decoded.token_version ?? 0;
    const liveVersion = live.token_version ?? live.tokenVersion ?? 0;
    if (tokenVersion !== liveVersion) {
      res.status(401).json({ message: 'Session is no longer valid', code: 'TOKEN_VERSION_INVALID' });
      return;
    }

    req.user = {
      _id: String(live.id || live._id || userId),
      role: live.role || (live.admin_role ? 'admin' : 'customer'),
      // Live record only — never fall back to a token claim.
      admin_role: live.admin_role || undefined,
      permissions: live.permissions || [],
      status: live.status,
      token_version: liveVersion,
    };

    next();
  } catch (error) {
    res.status(401).json({ message: 'Not authorized, token failed' });
  }
};

/**
 * Admin principal gate. An `admin` *role* alone is no longer sufficient: the
 * principal must also carry an assigned sub-role, otherwise every monetary
 * route below would be reachable by a role with no matrix row.
 */
export const admin = (req: AuthRequest, res: Response, next: NextFunction): void => {
  const role = (req.user?.role || '').toLowerCase();
  if (req.user && (role === 'admin' || role === 'super_admin') && req.user.admin_role) {
    next();
  } else {
    res.status(403).json({ message: 'Not authorized as an admin' });
  }
};

/** Ceiling (role matrix) AND grant (`auth.admin_permissions`). */
export function hasAdminPermission(
  user: AuthRequest['user'],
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

export const checkPermission = (resource: string, action: string) => {
  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ message: 'Not authorized' });
      return;
    }
    const userRole = (req.user.role || '').toLowerCase();
    if (userRole !== 'admin' && userRole !== 'super_admin') {
      res.status(403).json({ message: 'Not authorized as an admin' });
      return;
    }
    if (hasAdminPermission(req.user, resource, action)) {
      next();
      return;
    }
    res.status(403).json({
      message: `Forbidden: Insufficient permissions for ${action} on ${resource}`,
    });
  };
};

export { internalAuth } from '@bharatclap/shared';

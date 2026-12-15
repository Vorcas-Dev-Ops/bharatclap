import jwt from 'jsonwebtoken';
import { Request, Response, NextFunction } from 'express';
import { getUserAuthState } from '../utils/internalApi';
import { PERMISSION_MATRIX as CANONICAL_PERMISSION_MATRIX, hasAdminPermission } from '@bharatclap/shared';

export interface AuthRequest extends Request {
  user?: {
    _id: string;
    role: string;
    admin_role?: 'super_admin' | 'operations_admin' | 'support_admin' | 'finance_admin';
    permissions?: string[];
  };
}

/** Canonical matrix (see @bharatclap/shared/auth/adminPermissions). */
export const PERMISSION_MATRIX = CANONICAL_PERMISSION_MATRIX;

export const checkPermission = (resource: string, action: string) => {
  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ message: 'Not authenticated' });
      return;
    }
    const userRole = (req.user.role || '').toLowerCase();
    const adminRole = (req.user.admin_role || '').toLowerCase();

    // A permission check only ever applies to an admin principal.
    if (userRole !== 'admin' && userRole !== 'super_admin') {
      res.status(403).json({ message: 'Not authorized as an admin' });
      return;
    }

    // Super Admin bypasses fine-grained checks — but only through the ASSIGNED
    // sub-role (the explicit matrix row `*: ['*']`), never through the legacy
    // top-level `role` claim. A token whose role string is 'super_admin' while
    // its live record carries no admin_role is not a Super Admin (F1).
    if (adminRole === 'super_admin') {
      return next();
    }

    // Fail CLOSED when no concrete admin sub-role is present.
    // Do NOT implicitly grant super_admin (previous behaviour allowed any admin
    // to approve refunds / mutate payments regardless of their actual sub-role).
    if (!adminRole) {
      res.status(403).json({ message: 'Forbidden: no administrative sub-role assigned' });
      return;
    }

    // Role matrix is a ceiling; the per-admin permission list may only narrow it.
    if (hasAdminPermission({ admin_role: adminRole, permissions: req.user.permissions }, resource, action)) {
      return next();
    }
    res.status(403).json({ message: `Forbidden: Insufficient permissions for ${action} on ${resource}` });
  };
};

export const protect = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  let token: string | undefined;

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

      // Revocation + status are enforced on every request against the live
      // record: admin access tokens live 7 days, so trusting the claim alone
      // would keep a blocked or logged-out admin working for a week.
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
        _id: user._id.toString(),
        role: user.role,
        // Preserve the live sub-role verbatim. Do NOT default to 'super_admin':
        // an admin without an explicit sub-role must not inherit full grants.
        admin_role: user.admin_role || undefined,
        permissions: user.permissions || [],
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
  // sub-role, otherwise no matrix row applies and everything downstream denies.
  if (req.user && (role === 'admin' || role === 'super_admin') && req.user.admin_role) {
    next();
  } else {
    res.status(403).json({ message: 'Not authorized as an admin' });
  }
};

export { internalAuth } from '@bharatclap/shared';



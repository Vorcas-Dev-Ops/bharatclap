import jwt from 'jsonwebtoken';
import { Request, Response, NextFunction } from 'express';
import { UserRepository } from '../repositories/userRepository';
import { AdminRepository } from '../repositories/adminRepository';
import { readAccessToken, PERMISSION_MATRIX as CANONICAL_PERMISSION_MATRIX, hasAdminPermission } from '@bharatclap/shared';

export interface AuthRequest<
  P = Record<string, string>,
  ResBody = any,
  ReqBody = any,
  ReqQuery = any,
  LocalsObj extends Record<string, any> = Record<string, any>
> extends Request<P, ResBody, ReqBody, ReqQuery, LocalsObj> {
  user?: {
    id: string;
    _id: string;
    role: string;
    admin_role?: 'super_admin' | 'operations_admin' | 'support_admin' | 'finance_admin';
    permissions?: string[];
    name?: string;
    profile_image?: string;
    subject_type?: 'admin';
  };
}

// Canonical matrix (F10) — auth-service no longer keeps its own copy, so a
// grant made in booking/provider/payment cannot be denied here for the same
// role. `hasAdminPermission` is ceiling AND grant: a `*:*` row in
// auth.admin_permissions can never exceed the role's matrix row.
export const PERMISSION_MATRIX = CANONICAL_PERMISSION_MATRIX;

function hasPermission(user: AuthRequest['user'], resource: string, action: string): boolean {
  if (!user) return false;
  return hasAdminPermission(
    { admin_role: user.admin_role, permissions: user.permissions },
    resource,
    action
  );
}

export const checkPermission = (resource: string, action: string) => {
  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ message: 'Not authenticated' });
      return;
    }

    if (hasPermission(req.user, resource, action)) {
      return next();
    }

    res.status(403).json({ message: `Forbidden: Insufficient permissions for ${action} on ${resource}` });
  };
};

export const protect = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  const token = readAccessToken(req);
  if (!token) {
    res.status(401).json({ message: 'Not authorized, no token' });
    return;
  }

  try {
    const secret = process.env.JWT_SECRET;
    if (!secret) {
      console.error('[AUTH] JWT_SECRET environment variable is not set');
      res.status(500).json({ message: 'Server misconfigured: auth secret not set' });
      return;
    }
    const decoded = jwt.verify(token, secret, { algorithms: ['HS256'] }) as { id: string; token_version?: number; subject_type?: string };
    const isAdminToken = decoded.subject_type === 'admin';
    const user = isAdminToken
      ? await AdminRepository.findById(decoded.id)
      : await UserRepository.findById(decoded.id);
      
    if (!user) {
      res.status(401).json({ message: 'Not authorized, user not found' });
      return;
    }

    // `status` is constrained to active/blocked on both auth.users and
    // auth.admins, so anything that is not active is refused (F6).
    if ((user as any).isDeleted || ((user as any).status && String((user as any).status).toLowerCase() !== 'active')) {
      res.status(403).json({ message: 'Account is suspended or has been deleted. Please contact support.', code: 'ACCOUNT_BLOCKED' });
      return;
    }

    const currentVersion = user.token_version ?? (user as any).tokenVersion ?? 0;
    const tokenVersion = decoded.token_version ?? 0;
    if (tokenVersion !== currentVersion) {
      res.status(401).json({ code: 'TOKEN_VERSION_INVALID', message: 'Session invalidated: logged out or token version changed' });
      return;
    }
    
    const uRole = isAdminToken ? 'admin' : ((user as any).role as string);
    req.user = {
      id: user.id,
      _id: String(user.id),
      role: uRole,
      // Live record only — an `admin` role never implies a sub-role.
      admin_role: ((user as any).admin_role || undefined),
      permissions: user.permissions || [],
      name: user.name,
      profile_image: (user as any).profile_image,
      subject_type: isAdminToken ? 'admin' : undefined
    };
    
    return next();
  } catch (error: any) {
    if (error.name === 'TokenExpiredError') {
      // Expected — client should refresh via POST /api/users/refresh
      res.status(401).json({ message: 'Not authorized, token expired' });
    } else {
      console.error('[AUTH] Token verification failed:', error.message);
      res.status(401).json({ message: 'Not authorized, token failed' });
    }
    return;
  }
};

export const admin = (req: AuthRequest, res: Response, next: NextFunction): void => {
  const role = (req.user?.role || '').toLowerCase();
  // Role alone is not authorization: an admin principal must also carry an
  // assigned sub-role, otherwise no matrix row applies and every gate denies.
  if (req.user && (role === 'admin' || role === 'super_admin') && req.user.admin_role) {
    next();
  } else {
    res.status(403).json({ message: 'Not authorized as an admin' });
  }
};

/**
 * Strict optional authentication for destructive or ownership-sensitive routes.
 * A missing credential is allowed; a supplied invalid, expired, revoked or blocked
 * credential is not. This is deliberately separate from optionalProtect, whose
 * best-effort behavior is appropriate for public OTP requests.
 */
export const optionalProtectStrict = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  const token = readAccessToken(req);
  if (!token) return next();

  try {
    const secret = process.env.JWT_SECRET;
    if (!secret) {
      res.status(500).json({ message: 'Server misconfigured: auth secret not set' });
      return;
    }
    const decoded = jwt.verify(token, secret, { algorithms: ['HS256'] }) as {
      id: string;
      token_version?: number;
      subject_type?: string;
    };
    const isAdminToken = decoded.subject_type === 'admin';
    const user = isAdminToken
      ? await AdminRepository.findById(decoded.id)
      : await UserRepository.findById(decoded.id);
    if (!user) {
      res.status(401).json({ message: 'Not authorized, user not found' });
      return;
    }
    if ((user as any).isDeleted || ((user as any).status && String((user as any).status).toLowerCase() !== 'active')) {
      res.status(403).json({ message: 'Account is suspended or has been deleted.', code: 'ACCOUNT_BLOCKED' });
      return;
    }
    const currentVersion = user.token_version ?? (user as any).tokenVersion ?? 0;
    if ((decoded.token_version ?? 0) !== currentVersion) {
      res.status(401).json({ code: 'TOKEN_VERSION_INVALID', message: 'Session invalidated' });
      return;
    }
    req.user = {
      id: user.id,
      _id: String(user.id),
      role: isAdminToken ? 'admin' : String((user as any).role),
      admin_role: ((user as any).admin_role || undefined),
      permissions: user.permissions || [],
      name: user.name,
      profile_image: (user as any).profile_image,
      subject_type: isAdminToken ? 'admin' : undefined,
    };
    return next();
  } catch (error: any) {
    res.status(401).json({ message: 'Not authorized, token failed' });
    return;
  }
};

// Optional: Decodes token if present but does NOT block unauthenticated requests.
// Used for routes that can be called both publicly and by logged-in users.
export const optionalProtect = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.split(' ')[1];
      const secret = process.env.JWT_SECRET;
      if (secret) {
        const decoded = jwt.verify(token, secret, { algorithms: ['HS256'] }) as { id: string; subject_type?: string };
        const isAdminToken = decoded.subject_type === 'admin';
        const user = isAdminToken
          ? await AdminRepository.findById(decoded.id)
          : await UserRepository.findById(decoded.id);
        if (user) {
          const uRole = isAdminToken ? 'admin' : ((user as any).role as string);
          req.user = {
            id: user.id,
            _id: String(user.id),
            role: uRole,
            // Live record only — never synthesise a sub-role from `role`.
            admin_role: ((user as any).admin_role || undefined),
            permissions: user.permissions || [],
            name: user.name,
            profile_image: (user as any).profile_image,
            subject_type: isAdminToken ? 'admin' : undefined
          };
        }
      }
    }
  } catch {
    // Ignore token errors — this middleware is optional
  }
  next();
};

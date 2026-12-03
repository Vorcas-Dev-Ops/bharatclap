import { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { AuthClient } from '../clients/auth.client';
import { CacheService } from '../cache/cache.service';
import { Logger } from '../logger/logger';

const ADMIN_ROLES = ['admin', 'super_admin', 'operations_admin', 'finance_admin', 'support_admin'];
const ADMIN_SUB_ROLES = ['super_admin', 'operations_admin', 'finance_admin', 'support_admin'];

// Live admin profiles are cached very briefly: the control plane is low-volume,
// and revocation (block / logout / token_version bump) must take effect within
// seconds, not at token expiry (admin access tokens live 7 days).
const PROFILE_CACHE_TTL_SEC = 15;
const profileCacheKey = (userId: string) => `admin:auth:profile:${userId}`;

const uniqueCorrelationId = () =>
  `corr_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;

function deny(req: Request, res: Response, status: number, message: string, errorCode: string): void {
  res.status(status).json({
    success: false,
    message,
    errorCode,
    correlationId: (req as any).correlationId,
    timestamp: new Date().toISOString(),
  });
}

export const authMiddleware = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  // Attach correlation ID (unique; request-scoped header takes precedence)
  (req as any).correlationId = (req.headers['x-correlation-id'] as string) || uniqueCorrelationId();

  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    deny(req, res, 401, 'Authentication required: missing or malformed Bearer token', 'UNAUTHENTICATED');
    return;
  }

  const token = authHeader.split(' ')[1];
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    Logger.error('[ADMIN-SERVICE AUTH] JWT_SECRET is not configured');
    deny(req, res, 500, 'Server configuration error', 'CONFIG_ERROR');
    return;
  }

  let decoded: any;
  try {
    decoded = jwt.verify(token, secret, { algorithms: ['HS256'] }) as any;
  } catch (err: any) {
    if (err.name === 'TokenExpiredError') {
      deny(req, res, 401, 'Authentication token has expired', 'TOKEN_EXPIRED');
      return;
    }
    deny(req, res, 401, 'Invalid authentication token', 'INVALID_TOKEN');
    return;
  }

  if (!decoded || (!decoded.id && !decoded._id)) {
    deny(req, res, 401, 'Invalid token payload: missing subject identifier', 'INVALID_TOKEN');
    return;
  }

  const userId = String(decoded.id || decoded._id);
  const tokenRole = (decoded.role || '').toLowerCase();
  if (!ADMIN_ROLES.includes(tokenRole)) {
    deny(req, res, 403, 'Forbidden: User is not authorized to access admin control plane', 'FORBIDDEN_NOT_ADMIN');
    return;
  }

  // Authoritative, LIVE admin record — role, permissions, status and
  // token_version all come from the database, never from token claims.
  let profile: any = null;
  let lookupError: any = null;
  try {
    profile = await CacheService.get<any>(profileCacheKey(userId));
    if (!profile) {
      profile = await AuthClient.getUserInternal(userId);
      if (profile) {
        await CacheService.set(profileCacheKey(userId), profile, PROFILE_CACHE_TTL_SEC);
      }
    }
  } catch (err: any) {
    lookupError = err;
  }

  if (lookupError || !profile) {
    // Fail closed: if the admin record cannot be verified, deny access.
    Logger.error('[ADMIN-SERVICE AUTH] Live admin profile lookup failed — denying access', {
      userId,
      error: lookupError?.message || 'profile not found',
    });
    deny(req, res, lookupError ? 503 : 403, 'Admin authorization service unavailable', 'AUTHZ_UNAVAILABLE');
    return;
  }

  const profileRole = (profile.role || '').toLowerCase();
  if (profileRole !== 'admin' && profileRole !== 'super_admin') {
    deny(req, res, 403, 'Forbidden: Insufficient privileges for admin control plane', 'FORBIDDEN_NOT_ADMIN');
    return;
  }

  // Revocation enforcement (mirrors auth-service protect):
  if (profile.status && profile.status !== 'active') {
    deny(req, res, 401, 'Admin account is not active', 'ADMIN_DISABLED');
    return;
  }
  if (profile.isDeleted) {
    deny(req, res, 401, 'Admin account is not active', 'ADMIN_DISABLED');
    return;
  }
  const liveVersion = Number(profile.token_version ?? profile.tokenVersion ?? 0);
  if (Number(decoded.token_version ?? 0) !== liveVersion) {
    deny(req, res, 401, 'Session revoked — please log in again', 'TOKEN_VERSION_INVALID');
    return;
  }

  // The sub-role must come from the live admin record (F9). A token claim can
  // never promote an account, and an account with no usable `admin_role` is
  // denied instead of being guessed at.
  const adminRole = (profile.admin_role || '').toLowerCase();
  if (!ADMIN_SUB_ROLES.includes(adminRole)) {
    deny(req, res, 403, 'Forbidden: no admin role assigned to this account', 'FORBIDDEN_NO_ADMIN_ROLE');
    return;
  }

  // Live record only — the token's `permissions` claim is not consulted (F9).
  const permissions = Array.isArray(profile.permissions) ? profile.permissions : [];

  (req as any).user = {
    id: userId,
    _id: userId,
    // `role` stays the principal type; the matrix row is `admin_role`.
    role: 'admin',
    admin_role: adminRole,
    name: profile.name || 'Admin User',
    permissions
  };
  // Forwarded to downstream services that gate routes behind protect/admin
  (req as any).accessToken = token;

  next();
};

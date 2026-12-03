import { Request, Response, NextFunction } from 'express';
import { AdminPermission, ADMIN_PERMISSION_CANONICAL_GRANT } from '../types/permissions';
import { RolePermissionsMap } from '../config/permissions.config';

export const requirePermission = (permission: AdminPermission) => {
  return (req: Request, res: Response, next: NextFunction): void => {
    const user = (req as any).user;
    if (!user || !user.role) {
      res.status(401).json({
        success: false,
        message: 'Authentication required: no active admin session',
        errorCode: 'UNAUTHENTICATED',
        correlationId: (req as any).correlationId || `corr_${Date.now()}`,
        timestamp: new Date().toISOString(),
      });
      return;
    }

    // Keyed on the assigned sub-role, which authMiddleware resolves from the
    // live admin record only (F9). An unassigned admin has no key here and is
    // denied — `role` is just the principal type ('admin').
    const userRole = ((user.admin_role || '') as string).toLowerCase();
    if (!userRole) {
      res.status(403).json({
        success: false,
        message: 'Forbidden: no admin role assigned to this account',
        errorCode: 'FORBIDDEN_NO_ADMIN_ROLE',
        correlationId: (req as any).correlationId || `corr_${Date.now()}`,
        timestamp: new Date().toISOString(),
      });
      return;
    }

    // super_admin has global access across all permissions (explicit matrix row)
    if (userRole === 'super_admin') {
      return next();
    }

    // The role map is a CEILING and the per-admin grant list may only narrow it
    // (F1/F10). The previous "permissions first" ordering let a stored
    // permission hand a support_admin a finance or settings surface, so a grant
    // is now accepted only when the role already allows the same permission.
    const allowed = RolePermissionsMap[userRole] || [];
    const inRoleCeiling = allowed.includes(permission);
    const grants = Array.isArray(user.permissions) ? user.permissions : [];
    // A stored per-admin grant may be the PascalCase enum value OR its canonical
    // dotted `resource:action` form (shared PERMISSION_MATRIX vocabulary). Accept
    // either so a dotted override never produces a false 403 (Correction C /
    // gap G2). The grant may only NARROW the role ceiling, never widen it.
    const dottedGrant = ADMIN_PERMISSION_CANONICAL_GRANT[permission];
    const grantHeld =
      grants.includes(permission) || (!!dottedGrant && grants.includes(dottedGrant));
    const narrowed = grants.length === 0 ? true : grantHeld;

    if (inRoleCeiling && narrowed) {
      return next();
    }

    res.status(403).json({
      success: false,
      message: `Forbidden: Missing required permission [${permission}] for role [${userRole}]`,
      errorCode: 'FORBIDDEN_PERMISSION',
      correlationId: (req as any).correlationId || `corr_${Date.now()}`,
      timestamp: new Date().toISOString(),
    });
  };
};


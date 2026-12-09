import { Response } from 'express';
import bcrypt from 'bcryptjs';
import { ADMIN_ROLES, grantsOutsideRoleCeiling, permissionsForRole } from '@bharatclap/shared';
import { AdminRepository } from '../../repositories/adminRepository';
import { AdminLogRepository } from '../../repositories/adminLogRepository';
import { RefreshTokenRepository } from '../../repositories/refreshTokenRepository';
import { AuthRequest } from '../../middleware/authMiddleware';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// permission strings that grant admin-management power — require explicit escalation confirmation
const ESCALATION_PERMISSIONS = ['admin_management:create', 'admin_management:edit', 'admin_management:deactivate', 'admin_management:*'];

const normalizeRole = (value: unknown): string => String(value ?? '').toLowerCase();
const isValidRole = (value: unknown): boolean =>
  (ADMIN_ROLES as readonly string[]).includes(normalizeRole(value));

/**
 * A per-admin grant may only NARROW the role's ceiling, so an out-of-ceiling
 * grant is refused at the door. Writing one used to succeed and then be
 * ignored by the request-time guard, which left the stored record claiming
 * capabilities the role never had.
 */
const rejectOutOfCeilingGrants = (
  res: Response,
  adminRole: string,
  permissions: string[] | undefined
): boolean => {
  const outside = grantsOutsideRoleCeiling(adminRole, permissions);
  if (outside.length === 0) return false;
  res.status(400).json({
    message: `These permissions are outside the '${adminRole}' role ceiling and cannot be granted`,
    outsideRoleCeiling: outside,
    roleCeiling: permissionsForRole(adminRole),
  });
  return true;
};

/**
 * POST /api/users/admin/manage-admins
 * Create a new admin account. Super_admin only.
 */
export const createAdmin = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    // ponytail: Disable direct admin creation with password until the single-use invite-link flow is implemented
    if (process.env.ENABLE_DIRECT_ADMIN_CREATION !== 'true') {
      res.status(403).json({
        message: 'Direct admin creation with password is disabled during transition. Admins must be invited via secure invite link.'
      });
      return;
    }

    const { name, email, phone, password, admin_role, permissions, confirmEscalation } = req.body;

    if (!name || !email || !password) {
      res.status(400).json({ message: 'Name, email, and password are required' });
      return;
    }

    // Check if granting admin_management permissions — require explicit confirmation
    const grantsAdminMgmt = (permissions || []).some((p: string) => ESCALATION_PERMISSIONS.includes(p));
    if (grantsAdminMgmt && !confirmEscalation) {
      res.status(400).json({
        message: 'Creating an admin with admin_management permissions requires confirmEscalation: true',
        requiresEscalationConfirmation: true,
      });
      return;
    }

    // F12: creating a super_admin is a privilege escalation in its own right and
    // needs the same explicit confirmation as granting admin_management.
    if (admin_role !== undefined && !isValidRole(admin_role)) {
      res.status(400).json({ message: `Invalid admin_role. Expected one of: ${ADMIN_ROLES.join(', ')}` });
      return;
    }
    if (normalizeRole(admin_role || 'support_admin') === 'super_admin' && !confirmEscalation) {
      res.status(400).json({
        message: 'Creating a super_admin requires confirmEscalation: true',
        requiresEscalationConfirmation: true,
      });
      return;
    }

    // The grants may only narrow the role's ceiling. Refusing an out-of-ceiling
    // grant here keeps `auth.admin_permissions` from accumulating rows that the
    // request-time guard would silently ignore.
    if (rejectOutOfCeilingGrants(res, normalizeRole(admin_role || 'support_admin'), permissions)) {
      return;
    }

    const existing = await AdminRepository.findByEmail(email.toLowerCase());
    if (existing) {
      res.status(409).json({ message: 'An account with this email already exists' });
      return;
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    const adminUserId = req.user?.id || req.user?._id;

    const newAdmin = await AdminRepository.create({
      name,
      email: email.toLowerCase(),
      phone: phone || null,
      password_hash: hashedPassword,
      admin_role: admin_role || 'support_admin',
      permissions: permissions || [],
      status: 'active',
      created_by: adminUserId,
    });

    await AdminLogRepository.createLog({
      adminId: adminUserId,
      adminName: req.user?.name || 'Unknown',
      action: 'ADMIN_CREATED',
      targetId: newAdmin.id,
      details: {
        created_email: email,
        admin_role: admin_role || 'support_admin',
        permissions: permissions || [],
      },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] as string,
    });

    res.status(201).json({
      _id: newAdmin.id,
      id: newAdmin.id,
      name: newAdmin.name,
      email: newAdmin.email,
      phone: newAdmin.phone,
      admin_role: newAdmin.admin_role,
      permissions: newAdmin.permissions,
      status: newAdmin.status,
      twoFactorEnabled: newAdmin.two_factor_enabled,
      message: 'Admin created. They must set up 2FA on first login.',
    });
  } catch (error: any) {
    console.error('[ADMIN_MGMT] Create error:', error.message);
    res.status(500).json({ message: 'Failed to create admin' });
  }
};

/**
 * GET /api/users/admin/manage-admins
 * Administrator directory plus the role counts the panel displays. Super_admin only.
 */
export const listAdmins = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const admins = await AdminRepository.listAdminSummaries();
    const currentUserId = req.user?.id || req.user?._id;

    const byRole: Record<string, number> = {};
    let activeCount = 0;
    for (const admin of admins) {
      byRole[admin.admin_role] = (byRole[admin.admin_role] || 0) + 1;
      if (admin.status === 'active') activeCount += 1;
    }

    res.json({
      count: admins.length,
      activeCount,
      suspendedCount: admins.length - activeCount,
      byRole,
      // The client disables the remove button from these two facts instead of
      // guessing at permissions.
      canRemoveAdmins: normalizeRole(req.user?.admin_role) === 'super_admin',
      currentAdminId: currentUserId,
      admins: admins.map((admin) => ({
        ...admin,
        role: 'admin',
        isSelf: admin.id === currentUserId,
      })),
    });
  } catch (error: any) {
    console.error('[ADMIN_MGMT] List error:', error.message);
    res.status(500).json({ message: 'Failed to list admins' });
  }
};

/**
 * DELETE /api/users/admin/manage-admins/:id
 * Remove another administrator. Super_admin only — `admin_management` is absent
 * from the canonical permission matrix on purpose, so only the wildcard row
 * reaches the guard that fronts this handler.
 */
export const removeAdmin = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    if (!UUID_RE.test(id)) {
      res.status(400).json({ message: 'Invalid administrator id' });
      return;
    }

    const target = await AdminRepository.findById(id);
    if (!target) {
      res.status(404).json({ message: 'Administrator not found' });
      return;
    }

    const currentUserId = req.user?.id || req.user?._id;
    if (currentUserId && id === currentUserId) {
      res.status(400).json({ message: 'You cannot remove your own administrator account.' });
      return;
    }

    // The platform has to keep one way in. ux_admins_one_super_admin already
    // limits it to a single active super administrator.
    if (normalizeRole(target.admin_role) === 'super_admin') {
      const superAdmins = await AdminRepository.countActiveSuperAdmins();
      if (superAdmins <= 1) {
        res.status(400).json({
          message: 'This is the only super administrator. Promote another account first, then remove this one.',
        });
        return;
      }
    }

    const removed = await AdminRepository.remove(id);
    if (!removed) {
      res.status(409).json({ message: 'This administrator was already removed.' });
      return;
    }

    // Sign them out everywhere: token_version moved, so access tokens fail the
    // live check, and every refresh token for the account is revoked.
    await RefreshTokenRepository.revokeAllForAdmin(id).catch((error: any) => {
      console.error('[ADMIN_MGMT] Session revocation failed:', error.message);
    });

    await AdminLogRepository.createLog({
      adminId: currentUserId,
      adminName: req.user?.name || 'Unknown',
      action: 'ADMIN_REMOVED',
      targetId: id,
      details: {
        target_email: target.email,
        target_name: target.name,
        admin_role: target.admin_role,
        status_before: target.status,
      },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] as string,
    });

    const remaining = await AdminRepository.listAdminSummaries();
    res.json({
      message: `${target.name || target.email} can no longer sign in.`,
      removedId: id,
      count: remaining.length,
    });
  } catch (error: any) {
    console.error('[ADMIN_MGMT] Remove error:', error.message);
    res.status(500).json({ message: 'Failed to remove admin' });
  }
};

/**
 * PATCH /api/users/admin/manage-admins/:id
 * Edit admin: change role, permissions, deactivate/reactivate, unlock 2FA.
 */
export const updateAdmin = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const { admin_role, permissions, status, unlock2fa, confirmEscalation } = req.body;

    const targetAdmin = await AdminRepository.findById(id);
    if (!targetAdmin) {
      res.status(404).json({ message: 'Admin not found' });
      return;
    }

    const currentUserId = req.user?.id || req.user?._id;
    // Prevent self-demotion of super_admin (safety)
    if (id === currentUserId && targetAdmin.admin_role === 'super_admin' && admin_role && admin_role !== 'super_admin') {
      res.status(400).json({ message: 'Cannot demote your own super_admin role' });
      return;
    }

    // Check escalation confirmation for admin_management permissions
    if (permissions) {
      const grantsAdminMgmt = permissions.some((p: string) => ESCALATION_PERMISSIONS.includes(p));
      if (grantsAdminMgmt && !confirmEscalation) {
        res.status(400).json({
          message: 'Granting admin_management permissions requires confirmEscalation: true',
          requiresEscalationConfirmation: true,
        });
        return;
      }
    }

    // F12: promoting an account to super_admin must be an explicit, confirmed
    // act — previously only the `permissions[]` contents were checked, so
    // `PATCH {admin_role:'super_admin'}` was a silent full-privilege grant.
    if (admin_role !== undefined) {
      if (!isValidRole(admin_role)) {
        res.status(400).json({ message: `Invalid admin_role. Expected one of: ${ADMIN_ROLES.join(', ')}` });
        return;
      }
      const isPromotionToSuper =
        normalizeRole(admin_role) === 'super_admin' && normalizeRole(targetAdmin.admin_role) !== 'super_admin';
      if (isPromotionToSuper && !confirmEscalation) {
        res.status(400).json({
          message: 'Promoting an admin to super_admin requires confirmEscalation: true',
          requiresEscalationConfirmation: true,
        });
        return;
      }
    }

    const updates: Record<string, any> = {};
    const changes: Record<string, any> = {};

    // The grants are validated against the role the admin will END UP with, so
    // a role change cannot smuggle in a grant the new role's ceiling forbids.
    const effectiveRole = admin_role !== undefined
      ? normalizeRole(admin_role)
      : normalizeRole(targetAdmin.admin_role);
    const effectivePermissions = permissions !== undefined
      ? permissions
      : targetAdmin.permissions;
    if (rejectOutOfCeilingGrants(res, effectiveRole, effectivePermissions)) {
      return;
    }

    if (admin_role !== undefined) {
      updates.admin_role = admin_role;
      changes.admin_role = admin_role;
    }
    if (permissions !== undefined) {
      updates.permissions = permissions;
      changes.permissions = permissions;
    }
    if (status !== undefined) {
      updates.status = status;
      changes.status = status;
    }
    if (unlock2fa) {
      updates.failed_otp_attempts = 0;
      updates.otp_locked_until = null;
      changes.unlock2fa = true;
    }

    const updated = await AdminRepository.update(targetAdmin.id, updates);

    await AdminLogRepository.createLog({
      adminId: currentUserId,
      adminName: req.user?.name || 'Unknown',
      action: status === 'blocked' ? 'ADMIN_DEACTIVATED' : unlock2fa ? 'ADMIN_2FA_UNLOCKED' : 'ADMIN_UPDATED',
      targetId: id,
      details: {
        target_email: targetAdmin.email,
        changes,
      },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] as string,
    });

    res.json({
      _id: updated?.id,
      id: updated?.id,
      name: updated?.name,
      email: updated?.email,
      admin_role: updated?.admin_role,
      permissions: updated?.permissions,
      status: updated?.status,
      twoFactorEnabled: updated?.two_factor_enabled,
      message: 'Admin updated successfully',
    });
  } catch (error: any) {
    console.error('[ADMIN_MGMT] Update error:', error.message);
    res.status(500).json({ message: 'Failed to update admin' });
  }
};

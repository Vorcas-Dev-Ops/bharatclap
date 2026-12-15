import { Request, Response } from 'express';
import { UserRepository } from '../../repositories/userRepository';
import { AdminRepository } from '../../repositories/adminRepository';
import { AdminLogRepository } from '../../repositories/adminLogRepository';
import { listOtpAudit, otpRetentionDays } from '../../services/otpAuditService';
import { OTP_PURPOSES } from '@bharatclap/shared';
import bcrypt from 'bcryptjs';

// @desc    Get all users
// @route   GET /api/users
// @access  Private/Admin
export const getUsers = async (req: Request, res: Response): Promise<void> => {
  try {
    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 20;
    const role = req.query.role as string;
    const status = req.query.status as string;
    const search = req.query.search as string;

    const { users, total } = await UserRepository.findWithPagination({
      page,
      limit,
      role,
      status,
      search,
    });
      
    res.json({ data: users, total, page, limit, pages: Math.ceil(total / limit) });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

const SAFE_PROFILE_FIELDS = [
  'id',
  '_id',
  'name',
  'email',
  'phone',
  'role',
  'gender',
  'profile_image',
  'status',
  'created_at',
] as const;

export const toSafeProfile = (row: any) => {
  const mappedRole = row.role || (row.admin_role ? 'admin' : undefined);
  const normalized: Record<string, any> = {
    ...row,
    id: row.id || row._id,
    _id: row.id || row._id,
    role: mappedRole,
  };
  return Object.fromEntries(
    SAFE_PROFILE_FIELDS.filter((f) => f in normalized && normalized[f] !== undefined).map((f) => [f, normalized[f]])
  );
};

// @desc    Get user by ID for internal validation (service-to-service)
// @route   GET /api/users/internal/:id
// @access  Internal (Service Key)
export const getUserInternalById = async (req: Request, res: Response): Promise<void> => {
  try {
    const targetId = req.params.id as string;
    if (!targetId) {
      res.status(404).json({ message: 'User not found' });
      return;
    }

    let user: any = await UserRepository.findById(targetId);
    if (!user) {
      user = await AdminRepository.findById(targetId);
    }
    if (!user) {
      res.status(404).json({ message: 'User not found' });
      return;
    }

    const version = user.token_version ?? user.tokenVersion ?? 0;
    const mappedRole = user.role || (user.admin_role ? 'admin' : undefined);

    res.json({
      id: user.id || user._id,
      _id: user.id || user._id,
      name: user.name,
      email: user.email,
      phone: user.phone,
      role: mappedRole,
      admin_role: user.admin_role,
      status: user.status,
      token_version: version,
      tokenVersion: version,
      isDeleted: Boolean(user.isDeleted || user.is_deleted),
      permissions: user.permissions || [],
      profile_image: user.profile_image,
      created_at: user.created_at,
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get user by ID
// @route   GET /api/users/:id
// @access  Private (Self or Admin)
export const getUserById = async (req: any, res: Response): Promise<void> => {
  try {
    const targetId = req.params.id;
    if (!targetId) {
      res.status(404).json({ message: 'User not found' });
      return;
    }

    const requestingUserId = req.user?.id || req.user?._id;
    const isSelf = String(requestingUserId) === String(targetId);
    const isAdmin = req.user?.subject_type === 'admin' || req.user?.role === 'admin' || req.user?.role === 'super_admin';

    if (!isSelf && !isAdmin) {
      res.status(403).json({ message: 'Forbidden: Not authorized to access this profile' });
      return;
    }

    let user: any = await UserRepository.findById(targetId);
    if (!user && (isAdmin || isSelf)) {
      user = await AdminRepository.findById(targetId);
    }
    if (!user) {
      res.status(404).json({ message: 'User not found' });
      return;
    }

    res.json(toSafeProfile(user));
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get user count stats (Internal API)
// @route   GET /api/users/stats
// @access  Public (Internal)
export const getUserStats = async (req: Request, res: Response): Promise<void> => {
  try {
    const stats = await UserRepository.getUserStats();
    res.json(stats);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get multiple users by IDs (Internal API)
// @route   POST /api/users/batch
// @access  Public (Internal)
export const getUsersBatch = async (req: Request, res: Response): Promise<void> => {
  try {
    const { ids } = req.body;
    if (!ids || !Array.isArray(ids)) {
      res.status(400).json({ message: 'Please provide an array of ids' });
      return;
    }
    const validIds = ids
      .map((id: any) => (typeof id === 'object' && id !== null ? (id._id || id.id || String(id)) : String(id)))
      .filter((id: string) => Boolean(id) && id.trim().length > 0);

    if (!validIds.length) {
      res.json([]);
      return;
    }
    const users = await UserRepository.findByIds(validIds);
    res.json(users.map(u => ({
      _id: u.id,
      id: u.id,
      name: u.name,
      email: u.email,
      phone: u.phone,
      profile_image: u.profile_image
    })));
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Update any user (Admin only)
// @route   PUT /api/users/:id
// @access  Private/Admin
export const updateUser = async (req: any, res: Response): Promise<void> => {
  try {
    const targetId = req.params.id as string;

    // `role`, `status` and `password` are privilege-bearing fields. Setting
    // `role` mints an administrator, `status` re-activates a suspended
    // account, and `password` takes the account over outright. The route used
    // to carry a bare `admin` guard, which meant ANY admin sub-role —
    // support_admin included — could rewrite any customer's credentials. The
    // route now also requires `users:update`, and these three fields are
    // reserved to super_admin, so an ordinary admin edit cannot escalate.
    const adminRole = String(req.user?.admin_role || '').toLowerCase();
    const isSuperAdmin = adminRole === 'super_admin';
    const PRIVILEGED_FIELDS = ['role', 'status', 'password'] as const;
    const attemptedPrivileged = PRIVILEGED_FIELDS.filter((f) => req.body?.[f] !== undefined);
    if (attemptedPrivileged.length > 0 && !isSuperAdmin) {
      res.status(403).json({
        message: `Forbidden: only a super_admin may change ${attemptedPrivileged.join(', ')}`,
        code: 'FORBIDDEN_PRIVILEGED_FIELD',
      });
      return;
    }

    const user = await UserRepository.findById(targetId);
    if (!user) {
      res.status(404).json({ message: 'User not found' });
      return;
    }

    const updates: Record<string, any> = {};
    if (req.body.name !== undefined) updates.name = req.body.name;
    if (req.body.email !== undefined) updates.email = req.body.email;
    if (req.body.phone !== undefined) updates.phone = req.body.phone;
    if (req.body.profile_image !== undefined) updates.profile_image = req.body.profile_image;
    if (isSuperAdmin && req.body.status !== undefined) updates.status = req.body.status.toLowerCase();
    if (isSuperAdmin && req.body.role !== undefined) updates.role = req.body.role.toLowerCase();

    if (isSuperAdmin && req.body.password) {
      const salt = await bcrypt.genSalt(10);
      updates.password_hash = await bcrypt.hash(req.body.password, salt);
    }

    const updated = await UserRepository.update(user.id, updates);
    if (!updated) {
      res.status(500).json({ message: 'Failed to update user' });
      return;
    }

    res.json({
      _id: updated.id,
      id: updated.id,
      name: updated.name,
      email: updated.email,
      phone: updated.phone,
      role: updated.role,
      gender: updated.gender,
      profile_image: updated.profile_image,
      status: updated.status,
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Delete a user (Soft Delete)
// @route   DELETE /api/users/:id
// @access  Private/Admin
export const deleteUser = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const user = await UserRepository.findById(id);
    if (!user) {
      res.status(404).json({ message: 'User not found' });
      return;
    }
    await UserRepository.softDelete(user.id);
    res.json({ message: 'User moved to trash (Soft Delete)' });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

export const getAdminActivityLogs = async (req: Request, res: Response): Promise<void> => {
  try {
    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 20;
    const offset = (page - 1) * limit;

    const { logs, total } = await AdminLogRepository.listLogs({ limit, offset });

    res.json({ success: true, data: logs, total, page, limit });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

export const createAdminActivityLogInternal = async (req: Request, res: Response): Promise<void> => {
  try {
    const { admin_id, admin_name, action, target_id, details, ip_address, user_agent } = req.body;
    
    await AdminLogRepository.createLog({
      adminId: admin_id,
      adminName: admin_name || 'System',
      action,
      targetId: target_id,
      details,
      ipAddress: ip_address,
      userAgent: user_agent
    });
    
    res.status(201).json({ success: true });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

export const searchUsersInternal = async (req: Request, res: Response): Promise<void> => {
  try {
    const { keyword } = req.body;
    if (!keyword || typeof keyword !== 'string' || !keyword.trim()) {
      res.json([]);
      return;
    }
    const users = await UserRepository.searchUsers(keyword);
    res.json(users.map(u => ({
      _id: u.id,
      id: u.id,
      name: u.name,
      email: u.email,
      phone: u.phone,
      role: u.role
    })));
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// Whitelists for the OTP audit log — every filter is matched against a known
// enum so an unexpected value degrades to "no filter" instead of an error and
// can never widen into arbitrary SQL. The purposes are the shared OTP
// vocabulary the send and verify paths enforce.
const OTP_AUDIT_STATUSES = ['active', 'consumed', 'locked'];
const OTP_AUDIT_CHANNELS = ['sms', 'email'];

const normDate = (v: unknown): string | undefined => {
  const s = String(v || '').trim();
  if (!s) return undefined;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
};

// @desc    Centralized OTP audit log (customer web + partner/provider).
//          Trace only — never the code digits. Access is itself audited.
// @route   GET /api/users/admin/otp-log
// @access  Private/Admin (users:view)
export const getOtpAuditLog = async (req: Request, res: Response): Promise<void> => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));

    let audience = String(req.query.audience || '').toLowerCase().trim();
    if (audience === 'partner') audience = 'provider';
    if (audience !== 'customer' && audience !== 'provider') audience = '';

    const statusRaw = String(req.query.status || '').toLowerCase().trim();
    const status = OTP_AUDIT_STATUSES.includes(statusRaw) ? statusRaw : undefined;

    const channelRaw = String(req.query.channel || '').toLowerCase().trim();
    const channel = OTP_AUDIT_CHANNELS.includes(channelRaw) ? channelRaw : undefined;

    const purposeRaw = String(req.query.purpose || '').toUpperCase().trim();
    const purpose = (OTP_PURPOSES as readonly string[]).includes(purposeRaw) ? purposeRaw : undefined;

    const search = String(req.query.search || '').trim().slice(0, 100) || undefined;
    const from = normDate(req.query.from);
    const to = normDate(req.query.to);

    const { data, total } = await listOtpAudit({
      page,
      limit,
      audience: audience || undefined,
      purpose,
      status,
      channel,
      from,
      to,
      search,
    });

    // Audit that this admin opened the OTP log (who/what filters/results).
    const adminUser: any = (req as any).user || {};
    await AdminLogRepository.createLog({
      adminId: adminUser.id || adminUser._id || null,
      adminName: adminUser.name || 'Admin',
      action: 'OTP_AUDIT_LOG_VIEWED',
      details: {
        page,
        limit,
        audience: audience || null,
        purpose: purpose || null,
        status: status || null,
        channel: channel || null,
        from: from || null,
        to: to || null,
        searched: Boolean(search),
        resultCount: total,
      },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    res.status(200).json({
      success: true,
      data,
      total,
      page,
      limit,
      pages: Math.max(1, Math.ceil(total / limit)),
      retentionDays: otpRetentionDays(),
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

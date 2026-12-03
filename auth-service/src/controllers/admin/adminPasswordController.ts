import { Response } from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { AuthRequest } from '../../middleware/authMiddleware';
import { AdminRepository } from '../../repositories/adminRepository';
import { AdminLogRepository } from '../../repositories/adminLogRepository';
import {
  AdminPasswordResetRepository,
  MAX_RESET_ATTEMPTS,
  RESET_CODE_TTL_MS,
} from '../../repositories/adminPasswordResetRepository';
import { hashOtp, safeEqualHex } from '../../utils/otpHash';
import { sendAdminEmailChangedAlert, sendAdminPasswordResetEmail } from '../../utils/adminMailer';
import { issueAdminSessionResponse } from '../../services/adminSession';

const BCRYPT_ROUNDS = 12;

/**
 * One body for every outcome of the request step: an unknown address, a blocked
 * administrator and a delivered code must be indistinguishable, otherwise the
 * endpoint becomes an oracle for which admin addresses exist.
 */
const RESET_REQUEST_ACCEPTED = {
  message: 'If that email belongs to an active administrator, a 6-digit code has been sent.',
};

const INVALID_CODE = { message: 'Invalid or expired code.' };

function generateOtp(): string {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
}

function auditLog(data: Parameters<typeof AdminLogRepository.createLog>[0]): void {
  // Auditing must never fail the operation: the credential change has already
  // happened, and `auth.admin_activity_logs` is append-only.
  AdminLogRepository.createLog(data).catch((err: any) => {
    console.error('[ADMIN_CREDENTIALS] audit log failed:', err?.message || err);
  });
}

/**
 * POST /api/users/admin/password-reset/request
 * Public. Issues a 6-digit code by email and invalidates any older open code.
 */
export const requestAdminPasswordReset = async (req: AuthRequest, res: Response): Promise<void> => {
  const email = String(req.body?.email || '').trim().toLowerCase();

  try {
    // A malformed address still gets the same answer, so validation errors are
    // not a second channel for enumeration.
    if (email) {
      const admin = await AdminRepository.findByEmail(email);
      if (admin && admin.status === 'active') {
        const otp = generateOtp();
        await AdminPasswordResetRepository.issue({
          adminId: admin.id,
          // The email is part of the digest, so it must be the same normalised
          // value at confirm time.
          otpHash: hashOtp(otp, email),
          expiresAt: new Date(Date.now() + RESET_CODE_TTL_MS),
          requestedIp: req.ip || null,
        });

        // Not awaited into the response: a mail provider outage must not change
        // the body or the status, or delivery success becomes observable.
        sendAdminPasswordResetEmail(admin.email, otp).catch((err: any) => {
          console.error('[ADMIN_PASSWORD_RESET] delivery failed:', err?.message || err);
        });
      }
    }

    res.json(RESET_REQUEST_ACCEPTED);
  } catch (error: any) {
    console.error('[ADMIN_PASSWORD_RESET] request error:', error?.message || error);
    res.status(500).json({ message: 'Could not process the request. Please try again.' });
  }
};

/**
 * POST /api/users/admin/password-reset/confirm
 * Public. Rotates the password behind a valid code.
 *
 * Deliberately does NOT issue a session. The administrator still has to sign in
 * with the new password and a TOTP code, so a stolen mailbox alone is not
 * enough to reach the console.
 */
export const confirmAdminPasswordReset = async (req: AuthRequest, res: Response): Promise<void> => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const otp = String(req.body?.otp || '').trim();
  const newPassword = String(req.body?.newPassword || '');

  try {
    const challenge = await AdminPasswordResetRepository.findOpenByEmail(email);
    if (!challenge) {
      res.status(400).json(INVALID_CODE);
      return;
    }

    if (
      challenge.admin_status !== 'active' ||
      challenge.admin_deleted_at ||
      challenge.attempts >= MAX_RESET_ATTEMPTS ||
      new Date(challenge.expires_at).getTime() <= Date.now()
    ) {
      res.status(400).json(INVALID_CODE);
      return;
    }

    if (!safeEqualHex(challenge.otp_hash, hashOtp(otp, email))) {
      const attempts = await AdminPasswordResetRepository.registerFailure(challenge.id);
      if (attempts >= MAX_RESET_ATTEMPTS) {
        // Only the lock-out is recorded. Logging every attempt would let an
        // unauthenticated caller fill an append-only table.
        auditLog({
          adminId: null,
          adminName: 'system:password-reset',
          action: 'ADMIN_PASSWORD_RESET_LOCKED',
          targetId: challenge.admin_id,
          details: { attempts, reason: 'max attempts reached' },
          ipAddress: req.ip,
          userAgent: req.headers['user-agent'] as string | undefined,
        });
      }
      res.status(400).json(INVALID_CODE);
      return;
    }

    // Claim the code before touching the password: two concurrent confirms must
    // resolve to exactly one rotation, not two.
    if (!(await AdminPasswordResetRepository.consume(challenge.id))) {
      res.status(400).json(INVALID_CODE);
      return;
    }

    const password_hash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
    await AdminRepository.update(challenge.admin_id, { password_hash });
    // Bumped separately so the increment is computed by the database rather
    // than from the version read above, which may already be stale.
    await AdminRepository.incrementTokenVersion(challenge.admin_id);

    auditLog({
      adminId: null,
      adminName: 'system:password-reset',
      action: 'ADMIN_PASSWORD_RESET_COMPLETED',
      targetId: challenge.admin_id,
      details: { email, sessionsRevoked: true },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] as string | undefined,
    });

    res.json({ message: 'Password updated. Sign in with your new password and 2FA.' });
  } catch (error: any) {
    console.error('[ADMIN_PASSWORD_RESET] confirm error:', error?.message || error);
    res.status(500).json({ message: 'Could not reset the password. Please try again.' });
  }
};

/**
 * POST /api/users/admin/credentials
 * Authenticated. Changes the sign-in email and/or the password after the caller
 * proves ownership with the current password.
 */
export const changeAdminCredentials = async (req: AuthRequest, res: Response): Promise<void> => {
  const adminId = req.user?.id;
  if (!adminId) {
    res.status(401).json({ message: 'Not authenticated' });
    return;
  }

  const currentPassword = String(req.body?.currentPassword || '');
  const rawEmail = req.body?.newEmail;
  const rawPassword = req.body?.newPassword;
  const newEmail = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
  const newPassword = typeof rawPassword === 'string' ? rawPassword : '';

  try {
    const me = await AdminRepository.findById(adminId);
    if (!me) {
      res.status(404).json({ message: 'Administrator account not found.' });
      return;
    }

    // 403, not 401: the caller is authenticated, the re-authentication proof is not.
    if (!currentPassword || !(await bcrypt.compare(currentPassword, me.password_hash))) {
      res.status(403).json({ message: 'Current password is incorrect.' });
      return;
    }

    const emailChanged = Boolean(newEmail) && newEmail !== String(me.email).toLowerCase();
    const passwordChanged = Boolean(newPassword);

    if (!emailChanged && !passwordChanged) {
      res.status(400).json({ message: 'Nothing to change.' });
      return;
    }

    const updates: Record<string, any> = {};
    if (emailChanged) updates.email = newEmail;
    if (passwordChanged) updates.password_hash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);

    try {
      await AdminRepository.update(adminId, updates);
    } catch (err: any) {
      // Two admins on one mailbox would make password reset ambiguous, so the
      // unique index is the authority here rather than a pre-flight check.
      if (err?.code === '23505') {
        res.status(409).json({ message: 'That email address is already used by another administrator.' });
        return;
      }
      throw err;
    }

    await AdminRepository.incrementTokenVersion(adminId);
    const refreshed = await AdminRepository.findById(adminId);
    if (!refreshed) {
      res.status(404).json({ message: 'Administrator account not found.' });
      return;
    }

    auditLog({
      adminId,
      adminName: me.name || me.email,
      action: 'ADMIN_CREDENTIALS_CHANGED',
      targetId: adminId,
      details: {
        emailChanged,
        passwordChanged,
        previousEmail: emailChanged ? me.email : undefined,
        sessionsRevoked: true,
      },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] as string | undefined,
    });

    if (emailChanged) {
      // The alert goes to the OLD address: if the new one is not the owner's,
      // the legitimate holder still learns about it.
      sendAdminEmailChangedAlert(me.email, newEmail).catch((err: any) => {
        console.error('[ADMIN_CREDENTIALS] change alert failed:', err?.message || err);
      });
    }

    // Every other device is now rejected by the token_version check. Re-issue
    // this one so the caller is not thrown out of the form they just used.
    await issueAdminSessionResponse(
      req,
      res,
      { ...refreshed, role: 'admin' },
      undefined,
      { credentialsChanged: true }
    );
  } catch (error: any) {
    console.error('[ADMIN_CREDENTIALS] change error:', error?.message || error);
    res.status(500).json({ message: 'Could not update the credentials. Please try again.' });
  }
};

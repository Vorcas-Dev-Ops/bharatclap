import { Request, Response } from 'express';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import speakeasy from 'speakeasy';
import * as QRCode from 'qrcode';
import { AdminRepository } from '../../repositories/adminRepository';
import { AdminHandoverRepository } from '../../repositories/adminHandoverRepository';
import { AdminLogRepository } from '../../repositories/adminLogRepository';
import { RefreshTokenRepository } from '../../repositories/refreshTokenRepository';
import { issueAdminSessionResponse } from '../../services/adminSession';
import { AuthRequest } from '../../middleware/authMiddleware';
import {
  NAME_REGEX,
  NAME_MSG,
  EMAIL_REGEX,
  EMAIL_MSG,
  PASSWORD_REGEX,
  PASSWORD_MSG,
} from '../../middleware/validate';
import { encrypt, decrypt } from '@bharatclap/shared';

/**
 * Admin ownership handover.
 *
 * Step 1 (authenticated): the outgoing admin proves possession of the current
 *   6-digit authenticator code and receives a single-use handover code.
 * Step 2 (public): the incoming admin redeems the handover code, sets their own
 *   name/email/password and scans a fresh QR code.
 * Step 3 (public): the incoming admin confirms the new 6-digit code and the
 *   credential row is rotated in place; every session held by the outgoing
 *   admin is revoked through a token_version bump.
 */

const HANDOVER_TTL_MS = 30 * 60 * 1000;
const HANDOVER_CODE_REGEX = /^[a-f0-9]{64}$/i;
const MAX_OTP_ATTEMPTS = 5;

const sha256 = (value: string) => crypto.createHash('sha256').update(value).digest('hex');

const generateRecoveryCodes = (): string[] => {
  const codes: string[] = [];
  for (let i = 0; i < 8; i++) {
    codes.push(crypto.randomBytes(5).toString('hex').toUpperCase());
  }
  return codes;
};

const maskEmail = (email?: string | null): string | null => {
  if (!email) return null;
  const [local, domain] = email.split('@');
  if (!domain) return '***';
  const head = local.slice(0, 1);
  return `${head}${'*'.repeat(Math.max(local.length - 1, 2))}@${domain}`;
};

const appName = () => process.env.APP_NAME || 'BharatClap Admin';

const isExpired = (expiresAt: Date | string) => new Date(expiresAt).getTime() <= Date.now();

const clientIp = (req: Request) => req.ip || null;

/**
 * TOTP secrets are encrypted at rest using AES-256-GCM (shared encryption.ts).
 * During the migration window, existing plaintext values are still readable.
 */
const ENCRYPTED_PREFIX_RE = /^v[123]:/;

const encryptTotpSeed = (seed: string): string => encrypt(seed);

const decryptTotpSeed = (stored: string | null | undefined): string | null => {
  if (!stored) return null;
  if (ENCRYPTED_PREFIX_RE.test(stored)) {
    return decrypt(stored);
  }
  return stored;
};

/** Verifies a live TOTP code and, failing that, a one-time recovery code. */
async function verifyCurrentFactor(
  admin: NonNullable<Awaited<ReturnType<typeof AdminRepository.findById>>>,
  code: string,
  recoveryCode?: string
): Promise<{ ok: boolean; usedRecoveryCode: boolean }> {
  if (code && admin.totp_secret) {
    // Decrypt the stored TOTP seed for verification.
    const decryptedSecret = decryptTotpSeed(admin.totp_secret);
    if (decryptedSecret) {
      const validTotp = speakeasy.totp.verify({
        secret: decryptedSecret,
        encoding: 'base32',
        token: code,
        window: 2,
      });
      if (validTotp) return { ok: true, usedRecoveryCode: false };
    }
  }

  if (recoveryCode) {
    const codes = admin.two_factor_recovery || [];
    const normalized = String(recoveryCode).trim().toUpperCase();
    for (let i = 0; i < codes.length; i++) {
      if (await bcrypt.compare(normalized, codes[i])) {
        const remaining = [...codes];
        remaining.splice(i, 1);
        await AdminRepository.update(admin.id, { two_factor_recovery: remaining });
        return { ok: true, usedRecoveryCode: true };
      }
    }
  }

  return { ok: false, usedRecoveryCode: false };
}

/**
 * POST /api/users/admin/handover/initiate
 * Authenticated. Requires the current 6-digit code (or a recovery code).
 */
export const initiateHandover = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const adminId = req.user?.id || req.user?._id;
    if (!adminId) {
      res.status(401).json({ message: 'Not authenticated' });
      return;
    }

    const admin = await AdminRepository.findById(adminId);
    if (!admin || admin.deleted_at) {
      res.status(404).json({ message: 'Admin not found' });
      return;
    }

    if (admin.status !== 'active') {
      res.status(403).json({ message: 'This admin account is not active.' });
      return;
    }

    if (admin.otp_locked_until && new Date(admin.otp_locked_until) > new Date()) {
      const remainingMin = Math.ceil((new Date(admin.otp_locked_until).getTime() - Date.now()) / 60000);
      res.status(403).json({ message: `Account locked due to too many failed attempts. Try again in ${remainingMin} minute(s).` });
      return;
    }

    const is2faActive = Boolean(
      admin.totp_secret && admin.two_factor_recovery && admin.two_factor_recovery.length > 0
    );
    if (!is2faActive) {
      res.status(400).json({
        message: 'Enable two-factor authentication before handing over this account.',
        requiresTwoFactorSetup: true,
      });
      return;
    }

    const code = String(req.body?.code || '').trim().replace(/\s+/g, '');
    const recoveryCode = req.body?.recoveryCode ? String(req.body.recoveryCode).trim() : '';
    if (!code && !recoveryCode) {
      res.status(400).json({ message: 'Enter the current 6-digit authenticator code to continue.' });
      return;
    }

    const verified = await verifyCurrentFactor(admin, code, recoveryCode);
    if (!verified.ok) {
      const failedAttempts = (admin.failed_otp_attempts || 0) + 1;
      if (failedAttempts >= MAX_OTP_ATTEMPTS) {
        await AdminRepository.update(admin.id, {
          failed_otp_attempts: failedAttempts,
          otp_locked_until: new Date(Date.now() + 15 * 60 * 1000),
        });
        await AdminLogRepository.createLog({
          adminId: admin.id,
          adminName: admin.name,
          action: 'ADMIN_HANDOVER_BLOCKED',
          targetId: admin.id,
          details: { reason: '5 failed 2FA attempts during handover', ip: clientIp(req) },
        });
        res.status(403).json({ message: 'Account locked for 15 minutes due to too many failed attempts.' });
        return;
      }

      await AdminRepository.update(admin.id, { failed_otp_attempts: failedAttempts });
      res.status(401).json({
        message: 'Invalid 2FA code.',
        attemptsRemaining: MAX_OTP_ATTEMPTS - failedAttempts,
      });
      return;
    }

    // Only one live handover per credential.
    await AdminHandoverRepository.cancelActiveForAdmin(admin.id);

    const handoverCode = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + HANDOVER_TTL_MS);
    const handover = await AdminHandoverRepository.create({
      adminId: admin.id,
      codeHash: sha256(handoverCode),
      expiresAt,
      ipAddress: clientIp(req),
      userAgent: req.headers['user-agent'] || null,
    });

    await AdminRepository.update(admin.id, { failed_otp_attempts: 0, otp_locked_until: null });

    await AdminLogRepository.createLog({
      adminId: admin.id,
      adminName: admin.name,
      action: 'ADMIN_HANDOVER_INITIATED',
      targetId: admin.id,
      details: {
        handoverId: handover.id,
        adminRole: admin.admin_role,
        verification: verified.usedRecoveryCode ? 'recovery_code' : 'totp',
        expiresAt,
      },
      ipAddress: clientIp(req) || undefined,
      userAgent: req.headers['user-agent'] as string | undefined,
    });

    res.json({
      handoverId: handover.id,
      handoverCode,
      expiresAt,
      message:
        'Share this handover code with the new account owner. They must open /admin/handover on their own device within 30 minutes.',
    });
  } catch (error: any) {
    console.error('[HANDOVER] Initiate error:', error.message);
    res.status(500).json({ message: 'Failed to start handover' });
  }
};

/**
 * GET /api/users/admin/handover/status
 * Authenticated. Lets the settings screen resume or cancel a live handover.
 */
export const getHandoverStatus = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const adminId = req.user?.id || req.user?._id;
    if (!adminId) {
      res.status(401).json({ message: 'Not authenticated' });
      return;
    }

    const handover = await AdminHandoverRepository.findActiveForAdmin(adminId);
    if (!handover) {
      res.json({ active: false });
      return;
    }

    const expired = isExpired(handover.expires_at);
    if (expired) {
      await AdminHandoverRepository.markExpired(handover.id);
      res.json({ active: false });
      return;
    }

    res.json({
      active: true,
      handoverId: handover.id,
      status: handover.status,
      expiresAt: handover.expires_at,
      newEmail: maskEmail(handover.new_email),
      acceptedAt: handover.accepted_at,
      initiatedAt: handover.initiated_at,
    });
  } catch (error: any) {
    console.error('[HANDOVER] Status error:', error.message);
    res.status(500).json({ message: 'Failed to load handover status' });
  }
};

/**
 * POST /api/users/admin/handover/cancel
 * Authenticated. Cancels a live handover.
 */
export const cancelHandover = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const adminId = req.user?.id || req.user?._id;
    if (!adminId) {
      res.status(401).json({ message: 'Not authenticated' });
      return;
    }

    // Cancellation is always scoped to the caller's own credential, so a
    // client-supplied id can never target another admin's handover.
    const cancelled = (await AdminHandoverRepository.cancelActiveForAdmin(adminId)) > 0;

    if (!cancelled) {
      res.status(404).json({ message: 'No active handover to cancel' });
      return;
    }

    const admin = await AdminRepository.findById(adminId);
    await AdminLogRepository.createLog({
      adminId,
      adminName: admin?.name || 'unknown',
      action: 'ADMIN_HANDOVER_CANCELLED',
      targetId: adminId,
      details: { cancelledBy: 'outgoing_admin' },
      ipAddress: clientIp(req) || undefined,
    });

    res.json({ message: 'Handover cancelled' });
  } catch (error: any) {
    console.error('[HANDOVER] Cancel error:', error.message);
    res.status(500).json({ message: 'Failed to cancel handover' });
  }
};

/**
 * POST /api/users/admin/handover/accept
 * Public. The incoming admin redeems the handover code and links their device.
 */
export const acceptHandover = async (req: Request, res: Response): Promise<void> => {
  try {
    const handoverCode = String(req.body?.handoverCode || '').trim().toLowerCase();
    const name = String(req.body?.name || '').trim();
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');

    if (!HANDOVER_CODE_REGEX.test(handoverCode)) {
      res.status(400).json({ message: 'Enter the handover code exactly as shown to the previous owner.' });
      return;
    }
    if (!NAME_REGEX.test(name)) {
      res.status(400).json({ message: NAME_MSG });
      return;
    }
    if (!EMAIL_REGEX.test(email)) {
      res.status(400).json({ message: EMAIL_MSG });
      return;
    }
    if (!PASSWORD_REGEX.test(password)) {
      res.status(400).json({ message: PASSWORD_MSG });
      return;
    }

    const handover = await AdminHandoverRepository.findByCodeHash(sha256(handoverCode));
    if (!handover || !['pending', 'accepted'].includes(handover.status)) {
      res.status(404).json({ message: 'This handover code is invalid or has already been used.' });
      return;
    }
    if (isExpired(handover.expires_at)) {
      await AdminHandoverRepository.markExpired(handover.id);
      res.status(410).json({ message: 'This handover code has expired. Ask the current owner to start a new handover.' });
      return;
    }

    const admin = await AdminRepository.findById(handover.admin_id);
    if (!admin || admin.deleted_at || admin.status !== 'active') {
      await AdminHandoverRepository.markExpired(handover.id);
      res.status(409).json({ message: 'The account being handed over is no longer active.' });
      return;
    }

    const existing = await AdminRepository.findByEmail(email);
    if (existing && existing.id !== admin.id) {
      res.status(409).json({ message: 'That email address is already used by another admin account.' });
      return;
    }

    const passwordHash = await bcrypt.hash(password, 12);
    const secret = speakeasy.generateSecret({
      name: `${appName()} (${email})`,
      issuer: appName(),
    });
    const qrCode = await QRCode.toDataURL(secret.otpauth_url!);

    const updated = await AdminHandoverRepository.attachIdentity(handover.id, {
      name,
      email,
      passwordHash,
      pendingTotpSecret: encryptTotpSeed(secret.base32),
    });
    if (!updated) {
      res.status(409).json({ message: 'This handover code is no longer active.' });
      return;
    }

    await AdminLogRepository.createLog({
      adminId: admin.id,
      adminName: admin.name,
      action: 'ADMIN_HANDOVER_ACCEPTED',
      targetId: admin.id,
      details: { handoverId: handover.id, newEmail: email },
      ipAddress: clientIp(req) || undefined,
      userAgent: req.headers['user-agent'] as string | undefined,
    });

    res.json({
      handoverId: handover.id,
      qrCode,
      secret: secret.base32,
      expiresAt: handover.expires_at,
      message: 'Scan this QR code with your authenticator app, then enter the 6-digit code to finish.',
    });
  } catch (error: any) {
    console.error('[HANDOVER] Accept error:', error.message);
    if (error?.code === '23505') {
      res.status(409).json({ message: 'That email address is already used by another admin account.' });
      return;
    }
    res.status(500).json({ message: 'Failed to accept handover' });
  }
};

/**
 * POST /api/users/admin/handover/confirm
 * Public. The incoming admin proves possession of the new device; the
 * credential is rotated and every previous session is revoked.
 */
export const confirmHandover = async (req: Request, res: Response): Promise<void> => {
  try {
    const handoverCode = String(req.body?.handoverCode || '').trim().toLowerCase();
    const code = String(req.body?.code || '').trim().replace(/\s+/g, '');

    if (!HANDOVER_CODE_REGEX.test(handoverCode)) {
      res.status(400).json({ message: 'Enter the handover code exactly as shown to the previous owner.' });
      return;
    }
    if (!/^\d{6}$/.test(code)) {
      res.status(400).json({ message: 'Enter the 6-digit code from your authenticator app.' });
      return;
    }

    const handover = await AdminHandoverRepository.findByCodeHash(sha256(handoverCode));
    if (!handover || !['pending', 'accepted'].includes(handover.status)) {
      res.status(404).json({ message: 'This handover code is invalid or has already been used.' });
      return;
    }
    if (isExpired(handover.expires_at)) {
      await AdminHandoverRepository.markExpired(handover.id);
      res.status(410).json({ message: 'This handover code has expired. Ask the current owner to start a new handover.' });
      return;
    }
    if (!handover.new_password_hash || !handover.pending_totp_secret || !handover.new_email || !handover.new_name) {
      res.status(400).json({ message: 'Complete your details and link an authenticator before confirming.' });
      return;
    }

    // Decrypt the pending TOTP seed stored during handover acceptance.
    const pendingSecret = decryptTotpSeed(handover.pending_totp_secret);
    if (!pendingSecret) {
      console.error('[HANDOVER] Cannot decrypt pending TOTP secret for handover', handover.id);
      res.status(500).json({ message: '2FA configuration error' });
      return;
    }

    const valid = speakeasy.totp.verify({
      secret: pendingSecret,
      encoding: 'base32',
      token: code,
      window: 2,
    });
    if (!valid) {
      res.status(401).json({ message: 'Invalid code from your authenticator app. Please try again.' });
      return;
    }

    const plainCodes = generateRecoveryCodes();
    const recoveryHashes = await Promise.all(plainCodes.map(c => bcrypt.hash(c, 10)));

    const completed = await AdminHandoverRepository.complete({
      handoverId: handover.id,
      adminId: handover.admin_id,
      name: handover.new_name,
      email: handover.new_email,
      passwordHash: handover.new_password_hash,
      totpSecret: pendingSecret,
      recoveryHashes,
    });

    if (!completed) {
      res.status(409).json({ message: 'This handover is no longer active.' });
      return;
    }

    // Revoke every session belonging to the previous owner before the new
    // session is issued. The token_version bump in complete() already
    // invalidates all outstanding access tokens.
    await RefreshTokenRepository.revokeAllForAdmin(handover.admin_id);

    const admin = await AdminRepository.findById(handover.admin_id);
    if (!admin) {
      res.status(409).json({ message: 'Handover completed but the account could not be loaded. Please sign in.' });
      return;
    }

    await AdminLogRepository.createLog({
      adminId: admin.id,
      adminName: admin.name,
      action: 'ADMIN_HANDOVER_COMPLETED',
      targetId: admin.id,
      details: {
        handoverId: handover.id,
        newEmail: admin.email,
        adminRole: admin.admin_role,
        previousSessionsRevoked: true,
      },
      ipAddress: clientIp(req) || undefined,
      userAgent: req.headers['user-agent'] as string | undefined,
    });

    await issueAdminSessionResponse(req, res, { ...admin, role: 'admin' }, plainCodes);
  } catch (error: any) {
    console.error('[HANDOVER] Confirm error:', error.message);
    if (error?.code === '23505') {
      res.status(409).json({ message: 'That email address is already used by another admin account.' });
      return;
    }
    res.status(500).json({ message: 'Failed to complete handover' });
  }
};

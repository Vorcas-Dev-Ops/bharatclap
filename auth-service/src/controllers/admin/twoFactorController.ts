import { Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import speakeasy from 'speakeasy';
import * as QRCode from 'qrcode';
import { AdminRepository } from '../../repositories/adminRepository';
import { AdminLogRepository } from '../../repositories/adminLogRepository';
import { issueAdminSessionResponse } from '../../services/adminSession';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { encrypt, decrypt, DecryptionError } from '@bharatclap/shared';

/** How long a scanned-but-unconfirmed secret stays usable. */
const PENDING_SECRET_TTL_MS = 30 * 60 * 1000;

const pendingExpiry = () => new Date(Date.now() + PENDING_SECRET_TTL_MS);

/**
 * TOTP secrets are encrypted at rest using AES-256-GCM (shared encryption.ts).
 * During the migration window, existing plaintext values in the legacy columns
 * are still readable. The helpers below transparently handle both formats.
 */
const ENCRYPTED_PREFIX_RE = /^v[123]:/;

const encryptTotpSeed = (seed: string): string => encrypt(seed);

const decryptTotpSeed = (stored: string | null | undefined): string | null => {
  if (!stored) return null;
  // Already encrypted: decrypt.
  if (ENCRYPTED_PREFIX_RE.test(stored)) {
    return decrypt(stored); // throws DecryptionError on failure — fail-closed
  }
  // Legacy plaintext (pre-migration): return as-is.
  return stored;
};

/** Generate 8 random recovery codes (10-char alphanumeric) */
function generateRecoveryCodes(): string[] {
  const codes: string[] = [];
  for (let i = 0; i < 8; i++) {
    codes.push(crypto.randomBytes(5).toString('hex').toUpperCase());
  }
  return codes;
}

interface TempTokenPayload { id: string; purpose: 'two_factor_setup' | 'two_factor_verify'; }

function verifyTempToken(token: string): TempTokenPayload | null {
  try {
    const secret = process.env.JWT_SECRET;
    if (!secret) return null;
    return jwt.verify(token, secret) as TempTokenPayload;
  } catch {
    return null;
  }
}

/**
 * POST /api/users/admin/2fa/setup
 * Generate TOTP secret + QR code for first-time 2FA setup.
 * Requires a short-lived tempToken from the login step.
 */
export const setup2FA = async (req: Request, res: Response): Promise<void> => {
  try {
    const { tempToken } = req.body;
    const payload = verifyTempToken(tempToken);
    if (!payload || payload.purpose !== 'two_factor_setup') {
      res.status(401).json({ message: 'Invalid or expired setup token' });
      return;
    }

    const admin = await AdminRepository.findById(payload.id);
    if (!admin) {
      res.status(404).json({ message: 'Admin not found' });
      return;
    }

    // Only block if 2FA is already fully configured and verified
    if (admin.totp_secret && admin.two_factor_recovery && admin.two_factor_recovery.length > 0) {
      res.status(400).json({ message: '2FA is already enabled. Use change 2FA to reconfigure.' });
      return;
    }

    const appName = process.env.APP_NAME || 'BharatClap Admin';
    const secret = speakeasy.generateSecret({
      name: `${appName} (${admin.email})`,
      issuer: appName,
    });

    const qrCodeDataUrl = await QRCode.toDataURL(secret.otpauth_url!);

    // Stage the base32 secret. It is promoted to the live secret only after the
    // admin proves possession, so an abandoned setup can never lock the account out.
    // Encrypted at rest using AES-256-GCM (shared encryption.ts).
    await AdminRepository.update(admin.id, {
      pending_totp_secret: encryptTotpSeed(secret.base32),
      pending_totp_expires_at: pendingExpiry(),
    });

    res.json({
      secret: secret.base32,
      qrCode: qrCodeDataUrl,
      message: 'Scan the QR code with Google Authenticator, then verify with a code.',
    });
  } catch (error: any) {
    console.error('[2FA] Setup error:', error.message);
    res.status(500).json({ message: 'Failed to set up 2FA' });
  }
};

/**
 * POST /api/users/admin/2fa/verify-setup
 * Verify the first TOTP code to confirm setup.
 */
export const verifySetup2FA = async (req: Request, res: Response): Promise<void> => {
  try {
    const { tempToken, code } = req.body;
    const payload = verifyTempToken(tempToken);
    if (!payload || payload.purpose !== 'two_factor_setup') {
      res.status(401).json({ message: 'Invalid or expired setup token' });
      return;
    }

    const admin = await AdminRepository.findById(payload.id);
    if (!admin) {
      res.status(400).json({ message: 'Setup not initiated' });
      return;
    }

    // Prefer the staged secret; fall back to a secret staged by an older build
    // that wrote straight to totp_secret. Both are now encrypted at rest.
    const pendingExpired = Boolean(
      admin.pending_totp_expires_at && new Date(admin.pending_totp_expires_at).getTime() < Date.now()
    );
    const stagedSecretRaw = admin.pending_totp_secret || null;

    // A staged secret that has expired is the one the admin actually scanned,
    // so the code they are now typing belongs to it. Falling back to the
    // previous live secret here can only ever answer "Invalid code" — the
    // admin is entering a perfectly good code and gets blamed for it, five
    // times over, until the account locks. Report the real cause instead and
    // clear the stale staging slot.
    if (stagedSecretRaw && pendingExpired) {
      await AdminRepository.update(admin.id, {
        pending_totp_secret: null,
        pending_totp_expires_at: null,
      });
      res.status(400).json({ message: 'Setup session expired. Please generate a new QR code.' });
      return;
    }

    // Decrypt the stored seed (handles both legacy plaintext and encrypted).
    const stagedSecret = decryptTotpSeed(stagedSecretRaw);
    const liveSecret = decryptTotpSeed(admin.totp_secret);
    const candidateSecret = stagedSecret || liveSecret;

    if (!candidateSecret) {
      res.status(400).json({
        message: pendingExpired
          ? 'Setup session expired. Please generate a new QR code.'
          : 'Setup not initiated',
      });
      return;
    }

    const cleanCode = String(code || '').trim().replace(/\s+/g, '');
    const isValid = speakeasy.totp.verify({
      secret: candidateSecret,
      encoding: 'base32',
      token: cleanCode,
      window: 2, // Allow +/- 2 time steps (60s) for clock skew tolerance
    });

    if (!isValid) {
      res.status(401).json({ message: 'Invalid code. Please try again.' });
      return;
    }

    // Generate recovery codes
    const plainCodes = generateRecoveryCodes();
    const hashedCodes = await Promise.all(plainCodes.map(c => bcrypt.hash(c, 10)));

    // Activate 2FA in auth.admins and discard the staging slot.
    // The TOTP seed is encrypted at rest.
    await AdminRepository.update(admin.id, {
      totp_secret: encryptTotpSeed(candidateSecret),
      pending_totp_secret: null,
      pending_totp_expires_at: null,
      two_factor_recovery: hashedCodes,
      failed_otp_attempts: 0,
      otp_locked_until: null,
      last_login: new Date(),
    });

    await AdminLogRepository.createLog({
      adminId: admin.id,
      adminName: admin.name,
      action: stagedSecret ? 'ADMIN_2FA_CHANGED' : 'ADMIN_2FA_ENABLED',
      targetId: admin.id,
      details: { email: admin.email, recoveryCodesGenerated: 8 },
    });

    // Issue full tokens — also return recovery codes (shown ONCE)
    await issueAdminSessionResponse(req, res, { ...admin, role: 'admin' }, plainCodes);
  } catch (error: any) {
    console.error('[2FA] Verify setup error:', error.message);
    res.status(500).json({ message: 'Failed to verify 2FA setup' });
  }
};

/**
 * POST /api/users/admin/2fa/verify
 * Verify TOTP on login (2FA already enabled).
 */
export const verify2FA = async (req: Request, res: Response): Promise<void> => {
  try {
    const { tempToken, code } = req.body;
    const payload = verifyTempToken(tempToken);
    if (!payload || payload.purpose !== 'two_factor_verify') {
      res.status(401).json({ message: 'Invalid or expired verification token' });
      return;
    }

    const admin = await AdminRepository.findById(payload.id);
    if (!admin) {
      res.status(404).json({ message: 'Admin not found' });
      return;
    }

    // Check lockout
    if (admin.otp_locked_until && new Date(admin.otp_locked_until) > new Date()) {
      const remainingMs = new Date(admin.otp_locked_until).getTime() - Date.now();
      const remainingMin = Math.ceil(remainingMs / 60000);
      res.status(403).json({ message: `Account locked due to too many failed attempts. Try again in ${remainingMin} minute(s).` });
      return;
    }

    // Decrypt the stored TOTP seed for verification. Fails closed if the
    // encryption key is missing or the ciphertext is corrupted.
    const liveSecret = decryptTotpSeed(admin.totp_secret);
    if (!liveSecret) {
      console.error('[2FA] No TOTP secret found for admin', admin.id);
      res.status(500).json({ message: '2FA configuration error' });
      return;
    }
    const cleanCode = String(code || '').trim().replace(/\s+/g, '');
    const isValid = speakeasy.totp.verify({
      secret: liveSecret,
      encoding: 'base32',
      token: cleanCode,
      window: 2, // Allow +/- 2 time steps (60s) for clock skew tolerance
    });

    if (!isValid) {
      const failedAttempts = (admin.failed_otp_attempts || 0) + 1;

      // Lock after 5 failed attempts for 15 minutes
      if (failedAttempts >= 5) {
        const lockedUntil = new Date(Date.now() + 15 * 60 * 1000);
        await AdminRepository.update(admin.id, {
          failed_otp_attempts: failedAttempts,
          otp_locked_until: lockedUntil,
        });

        await AdminLogRepository.createLog({
          adminId: admin.id,
          adminName: admin.name,
          action: 'ADMIN_2FA_LOCKED',
          targetId: admin.id,
          details: { reason: '5 failed OTP attempts', lockedUntil },
        });

        res.status(403).json({ message: 'Account locked for 15 minutes due to too many failed OTP attempts.' });
        return;
      }

      await AdminRepository.update(admin.id, { failed_otp_attempts: failedAttempts });
      res.status(401).json({
        message: 'Invalid code',
        attemptsRemaining: 5 - failedAttempts,
      });
      return;
    }

    // Success — reset counters
    await AdminRepository.update(admin.id, {
      failed_otp_attempts: 0,
      otp_locked_until: null,
      last_login: new Date(),
    });

    await issueAdminSessionResponse(req, res, { ...admin, role: 'admin' });
  } catch (error: any) {
    console.error('[2FA] Verify error:', error.message);
    res.status(500).json({ message: 'Failed to verify 2FA' });
  }
};

/**
 * POST /api/users/admin/2fa/recover
 * Login using a one-time recovery code — bypasses TOTP and lockout.
 */
export const recover2FA = async (req: Request, res: Response): Promise<void> => {
  try {
    const { tempToken, recoveryCode } = req.body;
    const payload = verifyTempToken(tempToken);
    if (!payload || payload.purpose !== 'two_factor_verify') {
      res.status(401).json({ message: 'Invalid or expired verification token' });
      return;
    }

    const admin = await AdminRepository.findById(payload.id);
    if (!admin) {
      res.status(404).json({ message: 'Admin not found' });
      return;
    }

    const codes: string[] = admin.two_factor_recovery || [];
    if (codes.length === 0) {
      res.status(400).json({ message: 'No recovery codes available' });
      return;
    }

    // Find and consume the matching code
    let matchIndex = -1;
    for (let i = 0; i < codes.length; i++) {
      if (await bcrypt.compare(recoveryCode, codes[i])) {
        matchIndex = i;
        break;
      }
    }

    if (matchIndex === -1) {
      res.status(401).json({ message: 'Invalid recovery code' });
      return;
    }

    // Remove used code, reset lockout
    codes.splice(matchIndex, 1);
    await AdminRepository.update(admin.id, {
      two_factor_recovery: codes,
      failed_otp_attempts: 0,
      otp_locked_until: null,
      last_login: new Date(),
    });

    await AdminLogRepository.createLog({
      adminId: admin.id,
      adminName: admin.name,
      action: 'ADMIN_2FA_RECOVERY_USED',
      targetId: admin.id,
      details: { remainingCodes: codes.length },
    });

    await issueAdminSessionResponse(req, res, { ...admin, role: 'admin' });
  } catch (error: any) {
    console.error('[2FA] Recovery error:', error.message);
    res.status(500).json({ message: 'Failed to recover with backup code' });
  }
};

/**
 * POST /api/users/admin/2fa/reset
 * Authenticated admin resets their own 2FA by providing a valid current TOTP code.
 * Clears the secret and returns a tempToken so they can re-enroll immediately.
 */
export const reset2FA = async (req: Request, res: Response): Promise<void> => {
  try {
    const adminId = (req as any).user?.id || (req as any).user?._id;
    if (!adminId) {
      res.status(401).json({ message: 'Not authenticated' });
      return;
    }

    const { code } = req.body;
    if (!code) {
      res.status(400).json({ message: 'Current 2FA code is required' });
      return;
    }

    const admin = await AdminRepository.findById(adminId);
    if (!admin) {
      res.status(404).json({ message: 'Admin not found' });
      return;
    }

    if (!admin.totp_secret) {
      res.status(400).json({ message: '2FA is not enabled on this account' });
      return;
    }

    // Decrypt the stored TOTP seed for verification.
    const currentSecret = decryptTotpSeed(admin.totp_secret);
    if (!currentSecret) {
      console.error('[2FA] Cannot decrypt TOTP secret for admin', admin.id);
      res.status(500).json({ message: '2FA configuration error' });
      return;
    }

    // Verify the current TOTP code before allowing reset
    const isValid = speakeasy.totp.verify({
      secret: currentSecret,
      encoding: 'base32',
      token: code,
      window: 2,
    });

    if (!isValid) {
      res.status(401).json({ message: 'Invalid 2FA code. Provide your current authenticator code to reset.' });
      return;
    }

    // Clear 2FA data, including any half-scanned staged secret
    await AdminRepository.update(admin.id, {
      totp_secret: null,
      pending_totp_secret: null,
      pending_totp_expires_at: null,
      two_factor_recovery: [],
      failed_otp_attempts: 0,
      otp_locked_until: null,
    });

    await AdminLogRepository.createLog({
      adminId: admin.id,
      adminName: admin.name,
      action: 'ADMIN_2FA_RESET',
      targetId: admin.id,
      details: { email: admin.email, resetBy: 'self' },
    });

    // Issue a tempToken so the admin can immediately re-enroll
    const secret = process.env.JWT_SECRET;
    if (!secret) {
      res.status(500).json({ message: 'Server misconfigured' });
      return;
    }

    const tempToken = jwt.sign(
      { id: admin.id, purpose: 'two_factor_setup' as const },
      secret,
      { expiresIn: '10m' }
    );

    res.json({
      message: '2FA has been reset. Set up your new authenticator now.',
      tempToken,
    });
  } catch (error: any) {
    console.error('[2FA] Reset error:', error.message);
    res.status(500).json({ message: 'Failed to reset 2FA' });
  }
};

/**
 * GET /api/users/admin/2fa/status
 * Returns current 2FA status for the logged-in admin.
 */
export const get2FAStatus = async (req: Request, res: Response): Promise<void> => {
  try {
    const adminId = (req as any).user?.id || (req as any).user?._id;
    if (!adminId) {
      res.status(401).json({ message: 'Not authenticated' });
      return;
    }

    const admin = await AdminRepository.findById(adminId);
    if (!admin) {
      res.status(404).json({ message: 'Admin not found' });
      return;
    }

    const isEnabled = Boolean(admin.totp_secret && admin.two_factor_recovery && admin.two_factor_recovery.length > 0);
    const pendingExpired = Boolean(
      admin.pending_totp_expires_at && new Date(admin.pending_totp_expires_at).getTime() < Date.now()
    );
    res.json({
      twoFactorEnabled: isEnabled,
      hasPendingSetup: Boolean(admin.pending_totp_secret && !pendingExpired) ||
        Boolean(admin.totp_secret && (!admin.two_factor_recovery || admin.two_factor_recovery.length === 0)),
      pendingSetupExpiresAt: admin.pending_totp_secret && !pendingExpired ? admin.pending_totp_expires_at : null,
      recoveryCodesRemaining: admin.two_factor_recovery?.length || 0,
      isLocked: Boolean(admin.otp_locked_until && new Date(admin.otp_locked_until) > new Date()),
      adminRole: admin.admin_role,
      // Handover rotates this credential in place, so it requires a confirmed
      // 2FA secret: the outgoing owner must prove possession with a live code.
      canHandover: isEnabled,
    });
  } catch (error: any) {
    console.error('[2FA] Status error:', error.message);
    res.status(500).json({ message: 'Failed to fetch 2FA status' });
  }
};

/**
 * POST /api/users/admin/2fa/initiate-setup
 * Authenticated admin sets up 2FA for the first time from settings.
 */
export const initiateSetup2FA = async (req: Request, res: Response): Promise<void> => {
  try {
    const adminId = (req as any).user?.id || (req as any).user?._id;
    if (!adminId) {
      res.status(401).json({ message: 'Not authenticated' });
      return;
    }

    const admin = await AdminRepository.findById(adminId);
    if (!admin) {
      res.status(404).json({ message: 'Admin not found' });
      return;
    }

    if (admin.totp_secret && admin.two_factor_recovery && admin.two_factor_recovery.length > 0) {
      res.status(400).json({ message: '2FA is already enabled. Use change 2FA to reconfigure.' });
      return;
    }

    const appName = process.env.APP_NAME || 'BharatClap Admin';
    const secret = speakeasy.generateSecret({
      name: `${appName} (${admin.email})`,
      issuer: appName,
    });

    const qrCodeDataUrl = await QRCode.toDataURL(secret.otpauth_url!);

    await AdminRepository.update(admin.id, {
      pending_totp_secret: encryptTotpSeed(secret.base32),
      pending_totp_expires_at: pendingExpiry(),
    });

    const secretKey = process.env.JWT_SECRET;
    if (!secretKey) {
      res.status(500).json({ message: 'Server misconfigured' });
      return;
    }

    const tempToken = jwt.sign(
      { id: admin.id, purpose: 'two_factor_setup' as const },
      secretKey,
      { expiresIn: '10m' }
    );

    res.json({
      secret: secret.base32,
      qrCode: qrCodeDataUrl,
      tempToken,
      message: 'Scan the QR code with Google Authenticator, then verify with a code.',
    });
  } catch (error: any) {
    console.error('[2FA] Initiate setup error:', error.message);
    res.status(500).json({ message: 'Failed to initiate 2FA setup' });
  }
};

/**
 * POST /api/users/admin/2fa/change
 * Authenticated admin changes their 2FA details by verifying their current 2FA code (or recovery code).
 * Generates a new TOTP secret & QR code and returns a tempToken to complete setup with the new app.
 */
export const change2FA = async (req: Request, res: Response): Promise<void> => {
  try {
    const adminId = (req as any).user?.id || (req as any).user?._id;
    if (!adminId) {
      res.status(401).json({ message: 'Not authenticated' });
      return;
    }

    const { code, currentCode } = req.body;
    const inputCode = code || currentCode;
    if (!inputCode) {
      res.status(400).json({ message: 'Current 2FA code or recovery code is required' });
      return;
    }

    const admin = await AdminRepository.findById(adminId);
    if (!admin) {
      res.status(404).json({ message: 'Admin not found' });
      return;
    }

    const cleanCode = String(inputCode).trim().replace(/\s+/g, '');
    let isValid = false;

    // 1. Verify against current TOTP secret (decrypt from storage)
    const currentSecret = decryptTotpSeed(admin.totp_secret);
    if (currentSecret) {
      isValid = speakeasy.totp.verify({
        secret: currentSecret,
        encoding: 'base32',
        token: cleanCode,
        window: 2,
      });
    }

    // 2. If TOTP check didn't pass, check if it matches a recovery code
    if (!isValid && admin.two_factor_recovery && admin.two_factor_recovery.length > 0) {
      for (let i = 0; i < admin.two_factor_recovery.length; i++) {
        if (await bcrypt.compare(cleanCode, admin.two_factor_recovery[i])) {
          isValid = true;
          // Consume used recovery code
          const remaining = [...admin.two_factor_recovery];
          remaining.splice(i, 1);
          await AdminRepository.update(admin.id, { two_factor_recovery: remaining });
          break;
        }
      }
    }

    if (!isValid) {
      res.status(401).json({ message: 'Invalid 2FA code. Please enter the current code from your authenticator app.' });
      return;
    }

    // 3. Current 2FA verified! Generate new secret and QR code
    const appName = process.env.APP_NAME || 'BharatClap Admin';
    const newSecret = speakeasy.generateSecret({
      name: `${appName} (${admin.email})`,
      issuer: appName,
    });

    const qrCodeDataUrl = await QRCode.toDataURL(newSecret.otpauth_url!);

    // Store the new secret in the staging slot. The live totp_secret keeps
    // working until the new device is confirmed, so closing this dialog can no
    // longer lock the admin out. Encrypted at rest.
    await AdminRepository.update(admin.id, {
      pending_totp_secret: encryptTotpSeed(newSecret.base32),
      pending_totp_expires_at: pendingExpiry(),
      failed_otp_attempts: 0,
      otp_locked_until: null,
    });

    await AdminLogRepository.createLog({
      adminId: admin.id,
      adminName: admin.name,
      action: 'ADMIN_2FA_CHANGE_INITIATED',
      targetId: admin.id,
      details: { email: admin.email },
    });

    const secretKey = process.env.JWT_SECRET;
    if (!secretKey) {
      res.status(500).json({ message: 'Server misconfigured' });
      return;
    }

    const tempToken = jwt.sign(
      { id: admin.id, purpose: 'two_factor_setup' as const },
      secretKey,
      { expiresIn: '10m' }
    );

    res.json({
      message: 'Current 2FA verified. Scan the new QR code with your authenticator app, then enter the 6-digit code.',
      tempToken,
      secret: newSecret.base32,
      qrCode: qrCodeDataUrl,
    });
  } catch (error: any) {
    console.error('[2FA] Change error:', error.message);
    res.status(500).json({ message: 'Failed to change 2FA details' });
  }
};

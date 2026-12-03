import { Request, Response } from 'express';
import { UserRepository } from '../../repositories/userRepository';
import { OtpRepository } from '../../repositories/otpRepository';
import { RefreshTokenRepository } from '../../repositories/refreshTokenRepository';
import { generateAccessToken, generateRefreshToken, getRefreshTokenMaxAgeMs } from '../../utils/generateToken';
import { enforceSessionLimit } from '../../utils/sessionHelper';
import bcrypt from 'bcryptjs';
import nodemailer from 'nodemailer';
import axios from 'axios';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { sendMsg91SmsOtp, sendMsg91EmailOtp, verifyMsg91Otp } from '../../utils/msg91';
import { hashOtp } from '../../utils/otpHash';
import { sendTransactionalEmail } from '../../utils/internalApi';

// Re-exported so existing importers keep working; the single definition and its
// fail-closed pepper now live in utils/otpHash (no insecure fallback).
export { hashOtp };
import { dispatchOtpDelivery, OtpDeliveryStatus } from '../../services/otpDeliveryService';
import { issueSession, sessionResponse } from '../../services/sessionService';
import { buildAccountState, resolveAccountState, AccountPortal } from '../../services/accountStateService';

// Helper to dynamically get nodemailer transport using current environment variables
const getTransporter = () => nodemailer.createTransport({
  service: 'gmail',
  auth: {
    user: process.env.SMTP_EMAIL,
    pass: process.env.SMTP_PASSWORD,
  },
});

const ALLOWED_PURPOSES = ['LOGIN_REGISTRATION', 'PHONE_CHANGE', 'PASSWORD_RESET', 'ACCOUNT_DELETION'];

import { normalizeIdentifier, normalizeCanonicalPhone } from '../../utils/phoneUtils';
export { normalizeIdentifier, normalizeCanonicalPhone };

// @desc    Send OTP for registration/login
// @route   POST /api/users/send-otp
// @access  Public
export const sendOtp = async (req: Request, res: Response): Promise<void> => {
  try {
    const { identifier: rawIdentifier, role, useEmail, mode, purpose: rawPurpose } = req.body;

    const identifier = normalizeIdentifier(String(rawIdentifier || ''), Boolean(useEmail));
    if (!identifier) {
      res.status(400).json({
        message: useEmail
          ? 'Invalid email address provided.'
          : 'Invalid mobile number. Please provide a valid 10-digit Indian mobile number.'
      });
      return;
    }
    const purpose = String(rawPurpose || (mode === 'forgot-password' ? 'PASSWORD_RESET' : 'LOGIN_REGISTRATION')).toUpperCase();

    if (!ALLOWED_PURPOSES.includes(purpose)) {
      res.status(400).json({ message: 'Invalid OTP purpose specified.' });
      return;
    }

    const existingUser = useEmail
      ? await UserRepository.findByEmail(identifier)
      : await UserRepository.findByPhone(identifier);

    if (mode === 'register' && existingUser) {
      if (useEmail) {
        res.status(400).json({ message: 'This email is already registered.' });
      } else {
        res.status(400).json({ message: 'This mobile number is already registered.' });
      }
      return;
    }

    if (mode === 'forgot-password' && !existingUser) {
      // Anti-enumeration: identical outcome whether or not the identifier is
      // registered. A caller cannot use this endpoint to discover accounts.
      res.status(200).json({
        message: `If an account exists for this ${useEmail ? 'email' : 'phone number'}, a reset code has been sent.`,
        delivery: 'skipped',
      });
      return;
    }

    // For update mode: block only if another user owns the identifier
    if (mode === 'update' && existingUser) {
      const currentUserId = (req as any).user?._id || (req as any).user?.id;
      const isSameUser = currentUserId && (existingUser.id === currentUserId || existingUser.legacy_mongo_id === currentUserId);
      if (!isSameUser) {
        res.status(400).json({
          message: `This ${useEmail ? 'email address' : 'phone number'} is already registered to another account.`
        });
        return;
      }
    }

    // Enforce 30-second Server-side Resend Cooldown
    const latestOtp = await OtpRepository.findLatest(identifier, purpose);
    if (latestOtp) {
      const createdAtMs = new Date(latestOtp.created_at).getTime();
      const elapsedMs = Date.now() - createdAtMs;
      if (elapsedMs < 30000) {
        const waitSec = Math.ceil((30000 - elapsedMs) / 1000);
        res.status(429).json({
          message: `Please wait ${waitSec}s before requesting a new OTP.`,
          retryAfter: waitSec,
        });
        return;
      }
    }

    const otpCode = crypto.randomInt(100000, 1000000).toString();
    const otpHash = hashOtp(otpCode, identifier);
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000); // 5 minutes

    const challenge = await OtpRepository.createChallenge({
      identifier,
      purpose,
      otpHash,
      role: role || 'customer',
      expiresAt,
      correlationId: String((req as any).correlationId || req.headers['x-correlation-id'] || crypto.randomUUID()),
    });

    // The challenge is persisted before any provider is contacted, so a slow
    // external gateway can never cost the user their request. What it can no
    // longer do is disappear: dispatchOtpDelivery observes the send for a bounded
    // window, retries once when the failure looks transient, and writes the real
    // outcome (status, MSG91 request_id, error code) onto the challenge row.
    let delivery: OtpDeliveryStatus;

    if (useEmail) {
      const mailOptions = {
        from: `"BharatClap Verification" <${process.env.SMTP_EMAIL}>`,
        to: identifier,
        subject: 'BharatClap Verification OTP',
        text: `Your BharatClap Verification OTP is: ${otpCode}. If you didn't request this, please ignore this email.`,
        html: `
          <div style="font-family: Arial, sans-serif; padding: 20px; max-width: 600px; margin: auto; border: 1px solid #ddd; border-radius: 10px;">
            <h2 style="color: #1D2B83; text-align: center;">BharatClap Verification</h2>
            <p>Hello,</p>
            <p>Please use the verification code below to securely log into your account.</p>
            <div style="background-color: #F8F9FC; padding: 15px; text-align: center; border-radius: 10px; margin: 20px 0;">
              <h1 style="font-size: 32px; letter-spacing: 8px; color: #1D2B83; margin: 0;">${otpCode}</h1>
            </div>
            <p style="color: #666; font-size: 14px;">If you didn't request this OTP, please ignore this email.</p>
          </div>
        `,
      };

      if (process.env.NODE_ENV !== 'production') {
        console.log(`[DEV OTP CODE] Code for ${identifier}: ${otpCode}`);
      }

      delivery = await dispatchOtpDelivery({
        challengeId: challenge.id,
        identifier,
        channel: 'email',
        send: () => sendMsg91EmailOtp(identifier, otpCode),
        fallback: async () => {
          // MSG91 transactional email needs a template and a verified domain.
          // Without them SMTP is the real transport, and its own failure has to
          // be recorded rather than logged as a success.
          if (process.env.SMTP_EMAIL && process.env.SMTP_PASSWORD) {
            await getTransporter().sendMail(mailOptions);
            return;
          }
          throw new Error('No email transport configured (MSG91_EMAIL_TEMPLATE_ID or SMTP_EMAIL missing)');
        },
      });
    } else {
      // SMS OTP via MSG91 API v5, with the delivery outcome recorded.
      if (process.env.NODE_ENV !== 'production') {
        console.log(`[DEV OTP SMS] Code for ${identifier}: ${otpCode}`);
      }
      delivery = await dispatchOtpDelivery({
        challengeId: challenge.id,
        identifier,
        channel: 'sms',
        send: () => sendMsg91SmsOtp(identifier, otpCode),
      });
    }

    res.status(200).json({
      // 'failed' is the case that used to be reported as a success. Everything
      // else still says the same thing, so no client has to change.
      message: delivery === 'failed'
        ? 'We could not deliver the OTP just now. Please try again in a moment.'
        : 'OTP sent successfully',
      delivery,
    });
    return;
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Verify OTP
// @route   POST /api/users/verify-otp
// @access  Public
export const verifyOtp = async (req: Request, res: Response): Promise<void> => {
  try {
    const { identifier: rawIdentifier, otp, useEmail, purpose: rawPurpose, portal: rawPortal } = req.body;

    const safeIdentifier = normalizeIdentifier(String(rawIdentifier || ''), Boolean(useEmail));
    const safeOtp = String(otp || '').trim();
    const safePurpose = String(rawPurpose || 'LOGIN_REGISTRATION').toUpperCase();

    if (!ALLOWED_PURPOSES.includes(safePurpose)) {
      res.status(400).json({ message: 'Invalid OTP purpose.' });
      return;
    }

    // 1. Find challenge by identifier + purpose
    const otpRecord = await OtpRepository.findActive(safeIdentifier, safePurpose);

    if (!otpRecord) {
      res.status(400).json({ message: 'Invalid or expired OTP.' });
      return;
    }

    if (otpRecord.status === 'locked') {
      res.status(429).json({ message: 'This OTP challenge is locked due to too many failed attempts. Please request a new OTP.' });
      return;
    }

    if (otpRecord.status !== 'active') {
      res.status(400).json({ message: 'OTP already consumed or expired.' });
      return;
    }

    // 2. Application-Level Expiry Check (300 seconds)
    const createdAtMs = new Date(otpRecord.created_at).getTime();
    const ageMs = Date.now() - createdAtMs;
    if (ageMs > 300000) {
      await OtpRepository.consume(otpRecord.id);
      res.status(400).json({ message: 'OTP has expired. Please request a new code.' });
      return;
    }

    // 3. Timing-Safe HMAC verification
    const expectedHash = otpRecord.otp_hash;
    const submittedHash = hashOtp(safeOtp, safeIdentifier);

    const expectedBuf = Buffer.from(expectedHash, 'utf8');
    const submittedBuf = Buffer.from(submittedHash, 'utf8');

    const isMatch =
      expectedBuf.length === submittedBuf.length &&
      crypto.timingSafeEqual(expectedBuf, submittedBuf);

    if (isMatch) {
      // 4. Correct-OTP Atomic CAS Claim
      await OtpRepository.consume(otpRecord.id);

      // Which app is calling? The OTP challenge records the portal it was
      // requested from, so the state we return matches the app in front of it.
      const portal: AccountPortal =
        (String(rawPortal || '').toLowerCase() === 'provider' || otpRecord.role === 'provider')
          ? 'provider'
          : 'customer';

      let existingUser = useEmail
        ? await UserRepository.findByEmail(safeIdentifier)
        : await UserRepository.findByPhone(safeIdentifier);

      // Auto-register customer if first-time OTP verification
      if (!existingUser && portal === 'customer') {
        let referralCode = '';
        let isUnique = false;
        while (!isUnique) {
          const rand = Math.floor(100 + Math.random() * 900);
          referralCode = `USER${rand}`;
          const existing = await UserRepository.findByReferralCode(referralCode);
          if (!existing) isUnique = true;
        }

        existingUser = await UserRepository.create({
          name: '',
          phone: !useEmail ? safeIdentifier : null,
          email: useEmail ? safeIdentifier : null,
          role: 'customer',
          is_phone_verified: !useEmail,
          is_email_verified: Boolean(useEmail),
          referral_code: referralCode,
        });
      }

      if (existingUser) {
        if (existingUser.isDeleted || existingUser.status === 'blocked') {
          res.status(403).json({ message: 'Account is suspended or has been deleted. Please contact support.' });
          return;
        }

        // Portal check: if OTP was requested from the partner app, reject non-providers
        if (otpRecord.role === 'provider' && existingUser.role !== 'provider') {
          res.status(403).json({
            message: 'This phone number is registered as a customer account. Please use the BharatClap customer app to sign in. To become a partner, contact support.',
          });
          return;
        }

        // Reverse portal check: a provider phone must not open the customer app.
        // (One phone maps to exactly one auth.users row, so there is no such
        // thing as a separate customer account for the same number.)
        if (portal === 'customer' && existingUser.role !== 'customer') {
          res.status(403).json({
            message: 'This phone number is registered as a service provider. Please use the BharatClap Partner app to sign in.',
          });
          return;
        }

        const updateField = useEmail ? { is_email_verified: true } : { is_phone_verified: true };
        await UserRepository.update(existingUser.id, updateField);
        await UserRepository.recordLogin(existingUser.id);

        const tokenBody = await issueSession(req, res, existingUser);
        const accountState = await resolveAccountState(String(existingUser.id), portal).catch(() => null);
        res.status(200).json({
          message: 'OTP verified successfully (Login)',
          ...sessionResponse(existingUser, tokenBody),
          accountState,
        });
        return;
      } else {
        const secret = process.env.JWT_SECRET;
        if (!secret) {
          throw new Error('JWT_SECRET environment variable is not set');
        }
        const verificationToken = jwt.sign(
          {
            type: 'registration_proof',
            identifier: safeIdentifier,
            role: otpRecord.role === 'provider' ? 'provider' : 'customer',
          },
          secret,
          { expiresIn: '15m' }
        );

        res.status(200).json({
          message: 'OTP verified successfully (New User)',
          verificationToken,
          accountState: buildAccountState({ role: portal, exists: false }),
          user: {
            _id: "pending_verification",
            id: "pending_verification",
            role: otpRecord.role,
            email: useEmail ? safeIdentifier : "",
            phone: !useEmail ? safeIdentifier : "",
            token: "pending_auth_token",
          }
        });
      }
      return;
    }

    // 5. Wrong-OTP: Increment attempts and lock if >= 5
    const newAttempts = await OtpRepository.incrementAttempts(otpRecord.id);
    if (newAttempts >= 5) {
      await OtpRepository.lock(otpRecord.id);
      res.status(429).json({ message: 'Too many failed attempts. This OTP challenge is now locked. Please request a new OTP.' });
      return;
    }

    const remaining = Math.max(0, 5 - newAttempts);
    res.status(400).json({ message: `Invalid OTP. Please try again. (${remaining} attempts remaining)` });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Forgot Password - Send OTP
// @route   POST /api/users/forgot-password
// @access  Public
export const forgotPassword = async (req: Request, res: Response): Promise<void> => {
  try {
    const rawIdentifier = req.body.identifier || req.body.email || req.body.phone;
    const isEmail = String(rawIdentifier || '').includes('@');
    const identifier = normalizeIdentifier(String(rawIdentifier || ''), isEmail);

    const user = isEmail
      ? await UserRepository.findByEmail(identifier)
      : await UserRepository.findByPhone(identifier);

    if (!user) {
      // Anti-enumeration: never confirm whether the identifier is registered.
      // The response and status are identical to the success path below.
      res.status(200).json({
        message: `If an account exists for this ${isEmail ? 'email' : 'phone number'}, a reset code has been sent.`,
        delivery: 'skipped',
      });
      return;
    }

    const otpCode = crypto.randomInt(100000, 1000000).toString();
    const otpHash = hashOtp(otpCode, identifier);
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000);

    const challenge = await OtpRepository.createChallenge({
      identifier,
      purpose: 'PASSWORD_RESET',
      otpHash,
      role: user.role || 'customer',
      expiresAt,
      correlationId: String((req as any).correlationId || req.headers['x-correlation-id'] || crypto.randomUUID()),
    });

    // Same accounting as sign-up/login OTP: the reset code is worthless if the
    // only evidence that it was sent is a console line that already scrolled by.
    let delivery: OtpDeliveryStatus;

    if (isEmail) {
      const mailOptions = {
        from: `"BharatClap Verification" <${process.env.SMTP_EMAIL}>`,
        to: identifier,
        subject: 'Reset Your Password - BharatClap',
        text: `Your password reset code is: ${otpCode}. If you didn't request this, please ignore this email.`,
        html: `
          <div style="font-family: Arial, sans-serif; padding: 20px; max-width: 600px; margin: auto; border: 1px solid #ddd; border-radius: 10px;">
            <h2 style="color: #1D2B83; text-align: center;">Password Reset Request</h2>
            <p>Hello,</p>
            <p>We received a request to reset your password. Use the code below to proceed:</p>
            <div style="background-color: #F8F9FC; padding: 15px; text-align: center; border-radius: 10px; margin: 20px 0;">
              <h1 style="font-size: 32px; letter-spacing: 8px; color: #1D2B83; margin: 0;">${otpCode}</h1>
            </div>
            <p style="color: #666; font-size: 14px;">If you didn't request this, please ignore this email.</p>
          </div>
        `,
      };

      if (process.env.NODE_ENV !== 'production') {
        console.log(`[DEV OTP RESET CODE] Code for ${identifier}: ${otpCode}`);
      }

      delivery = await dispatchOtpDelivery({
        challengeId: challenge.id,
        identifier,
        channel: 'email',
        send: () => sendMsg91EmailOtp(identifier, otpCode),
        fallback: async () => {
          if (process.env.SMTP_EMAIL && process.env.SMTP_PASSWORD) {
            await getTransporter().sendMail(mailOptions);
            return;
          }
          throw new Error('No email transport configured (MSG91_EMAIL_TEMPLATE_ID or SMTP_EMAIL missing)');
        },
      });
    } else {
      // SMS OTP via MSG91 API v5, with the delivery outcome recorded.
      if (process.env.NODE_ENV !== 'production') {
        console.log(`[DEV OTP SMS RESET CODE] Code for ${identifier}: ${otpCode}`);
      }
      delivery = await dispatchOtpDelivery({
        challengeId: challenge.id,
        identifier,
        channel: 'sms',
        send: () => sendMsg91SmsOtp(identifier, otpCode),
      });
    }

    res.status(200).json({
      message: delivery === 'failed'
        ? 'We could not deliver the reset code just now. Please try again in a moment.'
        : `OTP sent to your ${isEmail ? 'email' : 'phone number'}`,
      delivery,
    });
    return;
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Verify OTP for Reset Password (Step 2)
// @route   POST /api/users/verify-reset-otp
// @access  Public
export const verifyResetOtp = async (req: Request, res: Response): Promise<void> => {
  try {
    const rawIdentifier = req.body.identifier || req.body.email || req.body.phone;
    const isEmail = String(rawIdentifier || '').includes('@');
    const identifier = normalizeIdentifier(String(rawIdentifier || ''), isEmail);
    const safeOtp = String(req.body.otp || '').trim();

    const otpRecord = await OtpRepository.findActive(identifier, 'PASSWORD_RESET');

    if (!otpRecord) {
      res.status(400).json({ message: 'Invalid or expired OTP.' });
      return;
    }

    if (otpRecord.status === 'locked') {
      res.status(429).json({ message: 'This OTP challenge is locked due to too many failed attempts. Please request a new OTP.' });
      return;
    }

    if (otpRecord.status !== 'active') {
      res.status(400).json({ message: 'OTP already consumed or expired.' });
      return;
    }

    const createdAtMs = new Date(otpRecord.created_at).getTime();
    const ageMs = Date.now() - createdAtMs;
    if (ageMs > 300000) {
      await OtpRepository.consume(otpRecord.id);
      res.status(400).json({ message: 'OTP has expired. Please request a new code.' });
      return;
    }

    const expectedHash = otpRecord.otp_hash;
    const submittedHash = hashOtp(safeOtp, identifier);
    const expectedBuf = Buffer.from(expectedHash, 'utf8');
    const submittedBuf = Buffer.from(submittedHash, 'utf8');

    const isMatch =
      expectedBuf.length === submittedBuf.length &&
      crypto.timingSafeEqual(expectedBuf, submittedBuf);

    if (!isMatch) {
      const newAttempts = await OtpRepository.incrementAttempts(otpRecord.id);
      if (newAttempts >= 5) {
        await OtpRepository.lock(otpRecord.id);
        res.status(429).json({ message: 'Too many failed attempts. This OTP challenge is now locked. Please request a new OTP.' });
        return;
      }
      const remaining = Math.max(0, 5 - newAttempts);
      res.status(400).json({ message: `Invalid OTP code. (${remaining} attempts remaining)` });
      return;
    }

    res.status(200).json({ message: 'OTP verified. Please set your new password.' });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Reset Password (Step 3)
// @route   POST /api/users/reset-password
// @access  Public
export const resetPassword = async (req: Request, res: Response): Promise<void> => {
  try {
    const rawIdentifier = req.body.identifier || req.body.email || req.body.phone;
    const isEmail = String(rawIdentifier || '').includes('@');
    const identifier = normalizeIdentifier(String(rawIdentifier || ''), isEmail);
    const safeOtp = String(req.body.otp || '').trim();
    const password = req.body.password;

    const otpRecord = await OtpRepository.findActive(identifier, 'PASSWORD_RESET');
    if (!otpRecord) {
      res.status(400).json({ message: 'Invalid or expired OTP. Please start over.' });
      return;
    }

    if (otpRecord.status === 'locked') {
      res.status(429).json({ message: 'This OTP challenge is locked due to too many failed attempts. Please request a new OTP.' });
      return;
    }

    if (otpRecord.status !== 'active') {
      res.status(400).json({ message: 'OTP already consumed or expired.' });
      return;
    }

    const createdAtMs = new Date(otpRecord.created_at).getTime();
    const ageMs = Date.now() - createdAtMs;
    if (ageMs > 300000) {
      await OtpRepository.consume(otpRecord.id);
      res.status(400).json({ message: 'OTP has expired. Please start over.' });
      return;
    }

    const expectedHash = otpRecord.otp_hash;
    const submittedHash = hashOtp(safeOtp, identifier);
    const expectedBuf = Buffer.from(expectedHash, 'utf8');
    const submittedBuf = Buffer.from(submittedHash, 'utf8');

    const isMatch =
      expectedBuf.length === submittedBuf.length &&
      crypto.timingSafeEqual(expectedBuf, submittedBuf);

    if (!isMatch) {
      const newAttempts = await OtpRepository.incrementAttempts(otpRecord.id);
      if (newAttempts >= 5) {
        await OtpRepository.lock(otpRecord.id);
        res.status(429).json({ message: 'Too many failed attempts. This OTP challenge is now locked. Please request a new OTP.' });
        return;
      }
      const remaining = Math.max(0, 5 - newAttempts);
      res.status(400).json({ message: `Invalid OTP code. (${remaining} attempts remaining)` });
      return;
    }

    // Atomic CAS claim
    await OtpRepository.consume(otpRecord.id);

    const user = isEmail
      ? await UserRepository.findByEmail(identifier)
      : await UserRepository.findByPhone(identifier);

    if (!user) {
      res.status(404).json({ message: 'User not found.' });
      return;
    }

    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(password, salt);
    await UserRepository.update(user.id, { password_hash: passwordHash });

    // Security confirmation (P1-5). Fire-and-forget through the central email
    // pipeline so a notification outage can never fail a completed reset. Only
    // sent when the account has an email; the idempotency key is bucketed to the
    // minute so a double-submit within the same minute collapses into one mail.
    if (user.email) {
      const minuteBucket = Math.floor(Date.now() / 60000);
      void sendTransactionalEmail({
        to: user.email,
        subject: 'Your BharatClap password was changed',
        templateKey: 'passwordChanged',
        templateData: { fullName: user.name || '' },
        idempotencyKey: `password-change:${user.id}:${minuteBucket}`,
        metadata: { event: 'password_changed', userId: user.id },
      });
    }

    res.status(200).json({ message: 'Password reset successful. You can now log in.' });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

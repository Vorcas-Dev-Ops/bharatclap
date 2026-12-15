import { Request, Response } from 'express';
import crypto from 'crypto';
import nodemailer from 'nodemailer';
import { UserRepository } from '../repositories/userRepository';
import { OtpRepository } from '../repositories/otpRepository';
import { AccountDeletionRepository } from '../repositories/accountDeletionRepository';
import { AuthRequest } from '../middleware/authMiddleware';
import { checkUserObligations, ObligationCheckError } from '../utils/deletionWorker';
import { withTransaction, DEFAULT_ACCOUNT_SUBJECT_TYPE, type AccountSubjectType } from '@bharatclap/shared';
import { getDb } from '../config/db';
import { hashOtp } from '../utils/otpHash';
import { normalizeIdentifier } from '../utils/phoneUtils';
import { sendMsg91SmsOtp, sendMsg91EmailOtp } from '../utils/msg91';
import { dispatchOtpDelivery } from '../services/otpDeliveryService';

const DELETION_OTP_TTL_MS = 5 * 60 * 1000;
const DELETION_PROOF_TTL_MS = 10 * 60 * 1000;
const DELETION_RESEND_COOLDOWN_MS = 30 * 1000;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

class DeletionProofError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeletionProofError';
  }
}

const getTransporter = () => nodemailer.createTransport({
  service: 'gmail',
  auth: {
    user: process.env.SMTP_EMAIL,
    pass: process.env.SMTP_PASSWORD,
  },
});

/** The identifier itself determines the channel; client useEmail is not authority. */
function normalizeDeletionIdentifier(raw: unknown): { identifier: string; channel: 'sms' | 'email' } | null {
  const value = String(raw || '').trim();
  if (!value) return null;
  if (value.includes('@')) {
    if (value.length > 254 || !EMAIL_REGEX.test(value)) return null;
    return { identifier: normalizeIdentifier(value, true), channel: 'email' };
  }
  const identifier = normalizeIdentifier(value, false);
  return identifier ? { identifier, channel: 'sms' } : null;
}

function hashDeletionToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function genericOtpResponse(res: Response): void {
  res.status(200).json({
    success: true,
    message: 'If an account exists for these details, a verification code has been sent.',
  });
}

// 1. Anti-Enumeration Public Web OTP Request
export const requestWebDeletionOtp = async (req: Request, res: Response): Promise<void> => {
  try {
    const normalized = normalizeDeletionIdentifier(req.body?.identifier);
    if (!normalized) {
      res.status(400).json({ message: 'Enter a valid mobile number or email address' });
      return;
    }

    const { identifier, channel } = normalized;
    const user = channel === 'email'
      ? await UserRepository.findByEmail(identifier)
      : await UserRepository.findByPhone(identifier);

    // Do not create challenges for missing, deleted or suspended accounts. The
    // response is identical, so this cannot be used to enumerate accounts.
    if (!user || user.isDeleted || user.status !== 'active') {
      genericOtpResponse(res);
      return;
    }

    const latest = await OtpRepository.findLatest(identifier, 'ACCOUNT_DELETION');
    if (latest && Date.now() - new Date(latest.created_at).getTime() < DELETION_RESEND_COOLDOWN_MS) {
      genericOtpResponse(res);
      return;
    }

    const otpCode = crypto.randomInt(100000, 1000000).toString();
    const challenge = await OtpRepository.createChallenge({
      identifier,
      purpose: 'ACCOUNT_DELETION',
      otpHash: hashOtp(otpCode, identifier),
      role: user.role,
      expiresAt: new Date(Date.now() + DELETION_OTP_TTL_MS),
    });

    if (channel === 'email') {
      await dispatchOtpDelivery({
        challengeId: challenge.id,
        identifier,
        channel: 'email',
        send: () => sendMsg91EmailOtp(identifier, otpCode),
        fallback: async () => {
          if (!process.env.SMTP_EMAIL || !process.env.SMTP_PASSWORD) {
            throw new Error('No email transport configured');
          }
          await getTransporter().sendMail({
            from: `"BharatClap Account Deletion" <${process.env.SMTP_EMAIL}>`,
            to: identifier,
            subject: 'Your BharatClap account deletion verification code',
            text: `Your BharatClap account deletion verification code is ${otpCode}. It expires in 5 minutes. If you did not request this, ignore this email.`,
          });
        },
      });
    } else {
      await dispatchOtpDelivery({
        challengeId: challenge.id,
        identifier,
        channel: 'sms',
        send: () => sendMsg91SmsOtp(identifier, otpCode),
      });
    }

    genericOtpResponse(res);
  } catch (error: any) {
    console.error('[DELETION OTP REQUEST ERROR]', error?.message || error);
    res.status(500).json({ message: 'Failed to request verification code' });
  }
};

// 2. Web OTP Verification for Deletion
export const verifyWebDeletionOtp = async (req: Request, res: Response): Promise<void> => {
  try {
    const normalized = normalizeDeletionIdentifier(req.body?.identifier);
    const otp = String(req.body?.otp || '').trim();
    if (!normalized || !/^\d{6}$/.test(otp)) {
      res.status(400).json({ message: 'Invalid or expired verification code' });
      return;
    }

    const verdict = await OtpRepository.consumeDeletionChallenge(
      normalized.identifier,
      hashOtp(otp, normalized.identifier),
      5
    );
    if (verdict.status === 'locked') {
      res.status(429).json({ message: 'Too many incorrect attempts. Request a new verification code.' });
      return;
    }
    if (verdict.status !== 'consumed') {
      res.status(400).json({ message: 'Invalid or expired verification code' });
      return;
    }

    const user = normalized.channel === 'email'
      ? await UserRepository.findByEmail(normalized.identifier)
      : await UserRepository.findByPhone(normalized.identifier);
    if (!user || user.isDeleted || user.status !== 'active') {
      res.status(200).json({
        success: true,
        verified: true,
        user_exists: false,
        message: 'Verification complete. No active account found.',
      });
      return;
    }

    const deletionToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = hashDeletionToken(deletionToken);
    const pool = getDb();
    const proofCreated = await withTransaction(pool, async (client) => {
      const lockedUser = await AccountDeletionRepository.lockUserForDeletion(user.id, client);
      if (!lockedUser || lockedUser.deleted_at || lockedUser.status !== 'active') return false;
      await AccountDeletionRepository.createProof(
        user.id,
        tokenHash,
        new Date(Date.now() + DELETION_PROOF_TTL_MS),
        client
      );
      return true;
    });
    if (!proofCreated) {
      res.status(200).json({ success: true, verified: true, user_exists: false, message: 'Verification complete. No active account found.' });
      return;
    }

    res.status(200).json({
      success: true,
      verified: true,
      user_exists: true,
      user_id: user.id,
      account_type: user.role === 'provider' ? 'PROVIDER' : 'CUSTOMER',
      deletion_token: deletionToken,
      deletion_token_expires_in: DELETION_PROOF_TTL_MS / 1000,
      message: 'Verification successful. Proceeding to deletion workflow.',
    });
  } catch (error: any) {
    console.error('[DELETION OTP VERIFY ERROR]', error?.message || error);
    res.status(500).json({ message: 'Verification failed' });
  }
};

// 3. Initiate Account Deletion (authenticated user or single-use deletion proof)
export const initiateAccountDeletion = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const authenticatedUserId = req.user?._id ? String(req.user._id) : null;
    if (authenticatedUserId && req.user?.role === 'admin') {
      res.status(403).json({ message: 'Admin accounts cannot be deleted through the user deletion workflow' });
      return;
    }

    const rawProof = String(req.body?.deletion_token || '').trim();
    if (!authenticatedUserId && !rawProof) {
      res.status(401).json({ message: 'A verified deletion proof is required' });
      return;
    }

    const proofHash = rawProof ? hashDeletionToken(rawProof) : null;
    const proof = proofHash ? await AccountDeletionRepository.findActiveProof(proofHash) : null;
    if (proofHash && !proof) {
      throw new DeletionProofError('Deletion proof is invalid, expired or already used');
    }

    const userId = authenticatedUserId || String(proof?.user_id || '');
    const suppliedUserId = String(req.body?.user_id || '').trim();
    if (suppliedUserId && suppliedUserId !== userId) {
      res.status(403).json({ message: 'Deletion identity does not match the verified account' });
      return;
    }

    const user = await UserRepository.findById(userId);
    if (!user || user.isDeleted) {
      res.status(404).json({ message: 'Account not found' });
      return;
    }
    const accountType: AccountSubjectType = user.role === 'provider' ? 'PROVIDER' : DEFAULT_ACCOUNT_SUBJECT_TYPE;
    const reason = String(req.body?.reason || 'User requested account deletion').trim().slice(0, 500);

    const obligations = await checkUserObligations(user.id, accountType);
    if (obligations.length > 0) {
      await UserRepository.incrementTokenVersion(user.id);
      res.clearCookie('jwt');
      res.status(409).json({
        success: false,
        status: 'BLOCKED_PENDING_OBLIGATION',
        blocking_obligations: obligations,
        support_url: `${process.env.FRONTEND_URL || 'https://bharatclap.in'}/support`,
        message: 'Account deletion cannot complete immediately due to pending obligations.',
      });
      return;
    }

    const eventId = `EVT-DEL-${crypto.randomUUID()}`;
    const { request } = await withTransaction(getDb(), async (client) => {
      // Serialize all initiations for this user, including authenticated retries
      // and public-proof requests, before checking/creating the active request.
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [userId]);
      const consumedProof = proofHash ? await AccountDeletionRepository.consumeProof(proofHash, client) : null;
      if (proofHash && (!consumedProof || consumedProof.user_id !== userId)) {
        throw new DeletionProofError('Deletion proof is invalid, expired or already used');
      }

      const lockedUser = await AccountDeletionRepository.lockUserForDeletion(userId, client);
      if (!lockedUser || lockedUser.deleted_at) {
        res.status(404).json({ message: 'Account not found' });
        throw new Error('ACCOUNT_NOT_FOUND');
      }

      const existing = await AccountDeletionRepository.findActiveRequest(userId, client);
      if (existing) {
        if (consumedProof) await AccountDeletionRepository.attachProofToRequest(consumedProof.id, existing.id, client);
        return { request: existing };
      }

      const scheduledDate = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
      const created = await AccountDeletionRepository.createRequest(user.id, reason, scheduledDate, client);
      await AccountDeletionRepository.createOutboxEvent(
        eventId,
        user.id,
        'ACCOUNT_DELETION_REQUESTED',
        { request_id: created.id, user_id: user.id, account_type: accountType, reason },
        client
      );
      await client.query(
        `UPDATE auth.users SET token_version = token_version + 1, updated_at = NOW() WHERE id = $1`,
        [user.id]
      );
      if (consumedProof) await AccountDeletionRepository.attachProofToRequest(consumedProof.id, created.id, client);
      return { request: created };
    });

    res.clearCookie('jwt');
    res.status(200).json({
      success: true,
      status: 'PROCESSING',
      request_id: request.id,
      message: 'Account deletion workflow initiated successfully.',
    });
  } catch (error: any) {
    if (error instanceof ObligationCheckError) {
      res.status(503).json({
        success: false,
        code: 'OBLIGATION_CHECK_UNAVAILABLE',
        message: 'We cannot verify account obligations right now. No deletion was initiated; please retry later.',
      });
      return;
    }
    if (error instanceof DeletionProofError) {
      res.status(401).json({ message: error.message, code: 'DELETION_PROOF_INVALID' });
      return;
    }
    if (error?.message === 'ACCOUNT_NOT_FOUND') return;
    console.error('[INITIATE DELETION ERROR]', error?.message || error);
    res.status(500).json({ message: 'Failed to initiate account deletion' });
  }
};

// 4. Get User Deletion Status. Public proof holders use a header, never a URL token.
export const getDeletionStatus = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const requestId = String(req.params.requestId || '');
    if (!UUID_REGEX.test(requestId)) {
      res.status(400).json({ message: 'Invalid deletion request ID' });
      return;
    }
    const request = await AccountDeletionRepository.findById(requestId);
    if (!request) {
      res.status(404).json({ message: 'Deletion request not found' });
      return;
    }

    const userId = req.user?._id ? String(req.user._id) : null;
    const isAdmin = req.user?.role === 'admin' && Boolean(req.user.admin_role);
    let authorized = Boolean(userId && (userId === request.user_id || isAdmin));
    if (!authorized) {
      const statusToken = String(req.headers['x-deletion-token'] || '').trim();
      if (statusToken && /^[0-9a-f]{64}$/i.test(statusToken)) {
        authorized = await AccountDeletionRepository.findConsumedProofByRequest(hashDeletionToken(statusToken), requestId);
      }
    }
    if (!authorized) {
      res.status(401).json({ message: 'Not authorized to view this deletion request' });
      return;
    }

    res.json({
      success: true,
      request_id: request.id,
      status: request.status,
      scheduled_at: request.scheduled_at,
      created_at: request.created_at,
    });
  } catch (error: any) {
    console.error('[DELETION STATUS ERROR]', error?.message || error);
    res.status(500).json({ message: 'Failed to retrieve deletion status' });
  }
};

// 5. Internal Status Check
export const getUserDeletionStatusInternal = async (req: Request, res: Response): Promise<void> => {
  try {
    const request = await AccountDeletionRepository.findActiveRequest(String(req.params.userId || ''));
    res.json({ hasActiveRequest: Boolean(request), status: request?.status || null });
  } catch (error: any) {
    res.status(500).json({ message: 'Failed to retrieve deletion status' });
  }
};

// 6. Admin List Requests
export const getAdminDeletionRequests = async (req: Request, res: Response): Promise<void> => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
    const { data, total } = await AccountDeletionRepository.listRequests(limit, (page - 1) * limit, {
      status: req.query.status ? String(req.query.status) : undefined,
      accountType: req.query.account_type ? String(req.query.account_type) : undefined,
    });
    res.json({ success: true, data, total, page, limit });
  } catch (error: any) {
    console.error('[ADMIN DELETION LIST ERROR]', error?.message || error);
    res.status(500).json({ message: 'Failed to retrieve deletion requests' });
  }
};

// 7. No financial movement is implemented by this endpoint. Fail closed rather
// than marking a request completed without settlement, refund or audit records.
export const adminClearFinancialAction = async (_req: Request, res: Response): Promise<void> => {
  res.status(409).json({
    success: false,
    code: 'FINANCIAL_CLEARANCE_NOT_IMPLEMENTED',
    message: 'Financial clearance must be completed through the audited settlement and refund workflows.',
  });
};

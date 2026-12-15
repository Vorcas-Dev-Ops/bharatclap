import express from 'express';
import rateLimit from 'express-rate-limit';
import { createRedisRateLimitStore } from '@bharatclap/shared';
import { redisClient, isRedisHealthy } from '../config/redis';
import { registerUser, loginUser, adminLogin, refreshUserToken, logoutUser, googleLogin } from '../controllers/user/authController';
import { sendOtp, verifyOtp, forgotPassword, verifyResetOtp, resetPassword } from '../controllers/user/verificationController';
import { getMe, updateMe, checkAvailability } from '../controllers/user/profileController';
import { getSessions, logoutDevice, logoutAllDevices } from '../controllers/user/sessionController';
import { getMyReferralCode, verifyReferralCode, getReferralHistory, onBookingCompletedInternal } from '../controllers/user/referralController';
import { getUsers, getUserById, getUserInternalById, getUserStats, getUsersBatch, updateUser, deleteUser, getAdminActivityLogs, createAdminActivityLogInternal, searchUsersInternal, getOtpAuditLog } from '../controllers/user/managementController';
import { requestOtp as phoneChangeRequestOtp, verifyOtp as phoneChangeVerifyOtp, getStatus as phoneChangeStatus } from '../controllers/user/phoneChangeController';
import { protect, admin, checkPermission, optionalProtect, optionalProtectStrict } from '../middleware/authMiddleware';
import { internalAuth } from '../middleware/internalAuth';
import { otpAbuseProtection } from '../middleware/otpAbuseProtection';
import { createAdmin, listAdmins, updateAdmin, removeAdmin } from '../controllers/admin/adminManagementController';
import { setup2FA, verifySetup2FA, verify2FA, recover2FA, reset2FA, change2FA, get2FAStatus, initiateSetup2FA } from '../controllers/admin/twoFactorController';
import { initiateHandover, getHandoverStatus, cancelHandover, acceptHandover, confirmHandover } from '../controllers/admin/handoverController';
import { requestAdminPasswordReset, confirmAdminPasswordReset, changeAdminCredentials } from '../controllers/admin/adminPasswordController';
import {
  validate,
  registerSchema,
  loginSchema,
  updateMeSchema,
  sendOtpSchema,
  verifyOtpSchema,
  forgotPasswordSchema,
  verifyResetOtpSchema,
  resetPasswordSchema,
  adminPasswordResetRequestSchema,
  adminPasswordResetConfirmSchema,
  adminCredentialsUpdateSchema
} from '../middleware/validate';

const router = express.Router();

const isProd = process.env.NODE_ENV === 'production';

/**
 * Build a rate limiter whose counters live in Redis.
 *
 * express-rate-limit's default store keeps counters in process memory, so the
 * effective limit is multiplied by the number of replicas behind the load
 * balancer: "10 login attempts per 15 minutes" silently becomes 30 behind
 * three instances. The store fails open, because losing the counter for a few
 * seconds during a Redis outage is recoverable while an endpoint that never
 * answers is not.
 *
 * Each limiter needs its own store instance and its own key prefix, otherwise
 * two limiters with the same window and limit would share one counter.
 */
const buildLimiter = (
  name: string,
  options: { windowMs: number; max: number; message: { message: string } }
) =>
  rateLimit({
    windowMs: options.windowMs,
    max: options.max,
    validate: false,
    message: options.message,
    store: createRedisRateLimitStore({
      client: redisClient,
      prefix: `rl:auth:${name}:`,
      isHealthy: isRedisHealthy,
    }),
  });

const loginLimiter = buildLimiter('login', {
  windowMs: 15 * 60 * 1000,
  max: isProd ? 10 : 500,
  message: { message: 'Too many login attempts from this IP, please try again after 15 minutes' }
});

const otpLimiter = buildLimiter('otp', {
  windowMs: 15 * 60 * 1000,
  max: isProd ? 5 : 200,
  message: { message: 'Too many OTP requests from this IP, please try again after 15 minutes' }
});

const deletionVerifyLimiter = buildLimiter('deletion-verify', {
  windowMs: 15 * 60 * 1000,
  max: isProd ? 20 : 500,
  message: { message: 'Too many deletion verification attempts, please try again later' }
});

const refreshLimiter = buildLimiter('refresh', {
  windowMs: 15 * 60 * 1000,
  max: isProd ? 30 : 1000,
  message: { message: 'Too many token refresh attempts from this IP, please try again later' }
});

// Handover is a two-person, three-step flow; keep it independent of the OTP
// budget so a mistyped 2FA code cannot lock the new owner out of step 2/3.
const handoverLimiter = buildLimiter('handover', {
  windowMs: 15 * 60 * 1000,
  max: isProd ? 10 : 300,
  message: { message: 'Too many handover attempts from this IP, please try again after 15 minutes' }
});

// Password reset keeps its own budget. The per-code attempt cap inside the
// endpoint is the primary control; this limiter only stops one IP from flooding
// the request step and burning the mail provider's quota.
const resetLimiter = buildLimiter('password-reset', {
  windowMs: 15 * 60 * 1000,
  max: isProd ? 12 : 300,
  message: { message: 'Too many password reset attempts from this IP, please try again after 15 minutes' }
});

const credentialLimiter = buildLimiter('credential', {
  windowMs: 15 * 60 * 1000,
  max: isProd ? 10 : 300,
  message: { message: 'Too many credential change attempts from this IP, please try again after 15 minutes' }
});

import { requestAccountDeletion, cancelAccountDeletion, exportUserData } from '../controllers/user/privacyController';
import {
  requestWebDeletionOtp,
  verifyWebDeletionOtp,
  initiateAccountDeletion,
  getDeletionStatus,
  getUserDeletionStatusInternal,
  getAdminDeletionRequests,
  adminClearFinancialAction,
} from '../controllers/accountDeletionController';

// Google Play Specification Account Deletion Routes
router.post('/deletion/request-otp', otpLimiter, otpAbuseProtection, requestWebDeletionOtp);
router.post('/deletion/verify-otp', deletionVerifyLimiter, verifyWebDeletionOtp);
router.post('/deletion/initiate', optionalProtectStrict, initiateAccountDeletion);
router.get('/deletion/status/:requestId', optionalProtectStrict, getDeletionStatus);
router.get('/internal/users/:userId/deletion-status', internalAuth, getUserDeletionStatusInternal);
router.get('/admin/deletion-requests', protect, admin, checkPermission('users', 'view'), getAdminDeletionRequests);
router.post('/admin/deletion-requests/:requestId/financial-action', protect, admin, adminClearFinancialAction);

router.get('/me', protect, getMe);
router.put('/me', protect, validate(updateMeSchema), updateMe);
router.post('/me/delete-request', protect, requestAccountDeletion);
router.delete('/me/delete-request', protect, cancelAccountDeletion);
router.get('/me/data-export', protect, exportUserData);
router.post('/check-availability', protect, checkAvailability);
router.get('/admin-activity-logs', protect, admin, checkPermission('settings', 'view'), getAdminActivityLogs);
// OTP audit log must be declared before the parameterised GET /:id below, or
// /admin/otp-log would be swallowed by the :id handler.
router.get('/admin/otp-log', protect, admin, checkPermission('users', 'view'), getOtpAuditLog);
router.post('/internal/admin-activity-log', internalAuth, createAdminActivityLogInternal);
router.get('/', protect, admin, checkPermission('users', 'view'), getUsers);
router.get('/stats', internalAuth, getUserStats);
router.post('/internal/search', internalAuth, searchUsersInternal);
router.post('/batch', internalAuth, getUsersBatch);

// Phone Number Change (authenticated, rate-limited)
router.get('/phone/change/status', protect, phoneChangeStatus);
router.post('/phone/change/request-otp', otpLimiter, otpAbuseProtection, protect, phoneChangeRequestOtp);
router.post('/phone/change/verify-otp', otpLimiter, protect, phoneChangeVerifyOtp);

router.get('/internal/:id', internalAuth, getUserInternalById);
router.get('/:id', protect, getUserById);
router.post('/register', loginLimiter, validate(registerSchema), registerUser);
router.post('/login', loginLimiter, validate(loginSchema), loginUser);
router.post('/google-login', loginLimiter, googleLogin);
router.post('/refresh', refreshLimiter, refreshUserToken);
router.post('/logout', logoutUser);

router.get('/sessions', protect, getSessions);
router.delete('/sessions/:sessionId', protect, logoutDevice);
router.delete('/sessions', protect, logoutAllDevices);

router.post('/send-otp', otpLimiter, otpAbuseProtection, optionalProtect, validate(sendOtpSchema), sendOtp);
router.post('/verify-otp', otpLimiter, validate(verifyOtpSchema), verifyOtp);
router.post('/forgot-password', otpLimiter, otpAbuseProtection, validate(forgotPasswordSchema), forgotPassword);
router.post('/verify-reset-otp', otpLimiter, validate(verifyResetOtpSchema), verifyResetOtp);
router.post('/reset-password', otpLimiter, validate(resetPasswordSchema), resetPassword);
// Editing a customer account is an admin write, and `updateUser` can also
// touch `role`, `status` and `password` — so it is a privilege-escalation
// surface, not a profile edit. It therefore carries a matrix cell instead of
// the bare `admin` guard it used to have (which meant "ANY admin sub-role,
// including support_admin, could rewrite any account's password").
// `users:update` is operations_admin + super_admin.
router.put('/:id', protect, admin, checkPermission('users', 'update'), updateUser);
// Deleting a customer account is stricter still: `users:delete` is held by no
// sub-role, so only the super_admin wildcard ceiling reaches it. The admin BFF
// draws the same line (CUSTOMER_DELETE is in no sub-role ceiling).
router.delete('/:id', protect, admin, checkPermission('users', 'delete'), deleteUser);

// Admin Login (public, rate-limited)
router.post('/admin/login', otpLimiter, adminLogin);

// Admin password reset (public — the emailed code is the only credential) and
// self-service credential change (authenticated, re-proof of password required).
router.post('/admin/password-reset/request', resetLimiter, otpAbuseProtection, validate(adminPasswordResetRequestSchema), requestAdminPasswordReset);
router.post('/admin/password-reset/confirm', resetLimiter, validate(adminPasswordResetConfirmSchema), confirmAdminPasswordReset);
router.post('/admin/credentials', credentialLimiter, protect, admin, validate(adminCredentialsUpdateSchema), changeAdminCredentials);

// Admin Management (super_admin only)
router.post('/admin/manage-admins', protect, admin, checkPermission('admin_management', 'create'), createAdmin);
router.get('/admin/manage-admins', protect, admin, checkPermission('admin_management', 'view'), listAdmins);
router.patch('/admin/manage-admins/:id', protect, admin, checkPermission('admin_management', 'edit'), updateAdmin);
// `admin_management` is deliberately absent from the canonical PERMISSION_MATRIX,
// so this guard can only be satisfied by the super_admin wildcard row.
router.delete('/admin/manage-admins/:id', protect, admin, checkPermission('admin_management', 'deactivate'), removeAdmin);

// Two-Factor Authentication (rate-limited, protected by tempToken)
router.post('/admin/2fa/setup', otpLimiter, setup2FA);
router.post('/admin/2fa/verify-setup', otpLimiter, verifySetup2FA);
router.post('/admin/2fa/verify', otpLimiter, verify2FA);
router.post('/admin/2fa/recover', otpLimiter, recover2FA);
router.post('/admin/2fa/reset', otpLimiter, protect, admin, reset2FA);
router.get('/admin/2fa/status', protect, admin, get2FAStatus);
router.post('/admin/2fa/initiate-setup', otpLimiter, protect, admin, initiateSetup2FA);
router.post('/admin/2fa/change', otpLimiter, protect, admin, change2FA);

// Admin ownership handover (2FA + new-device enrollment handoff)
router.post('/admin/handover/initiate', handoverLimiter, protect, admin, initiateHandover);
router.get('/admin/handover/status', protect, admin, getHandoverStatus);
router.post('/admin/handover/cancel', handoverLimiter, protect, admin, cancelHandover);
router.post('/admin/handover/accept', handoverLimiter, acceptHandover);
router.post('/admin/handover/confirm', handoverLimiter, confirmHandover);

// Referral Public/Protected routes
router.get('/referrals/my-code', protect, getMyReferralCode);
router.post('/referrals/verify', verifyReferralCode);
router.get('/referrals/history', protect, getReferralHistory);

// Referral Internal routes
router.post('/referrals/internal/on-booking-completed', internalAuth, onBookingCompletedInternal);

export default router;

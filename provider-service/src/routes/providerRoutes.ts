import express from 'express';
import { protect, admin, checkPermission, checkAnyPermission, checkKitApproval, providerOnly } from '../middleware/authMiddleware';
import { internalAuth } from '../middleware/internalAuth';
import { adminFinanceLimiter } from '../middleware/adminFinanceLimiter';
import { getMyProviderProfile, updateMyProviderProfile, getProviderPaymentProfile, updateProviderUpiProfile, submitForReview } from '../controllers/provider/profileController';

const router = express.Router();

// Provider Payment & UPI Profile Routes
router.get('/me/payment-profile', protect, providerOnly, getProviderPaymentProfile);
router.post('/me/upi-profile', protect, providerOnly, updateProviderUpiProfile);
import { updateMyAvailability, checkProviderAvailability, releaseProviderInternal } from '../controllers/provider/availabilityController';
import { updateLiveLocation, updateProviderLocationHttp, getLiveProvidersAdmin, getNearestProvidersAdmin } from '../controllers/provider/locationController';
import { processVerificationAction, getVerificationActions } from '../controllers/provider/verificationController';
import { getMyJobRequests, acceptJobRequest, rejectJobRequest, confirmReady, requestCancellation } from '../controllers/provider/jobRequestController';
import { getProviders, getProvidersBatch, getProvidersByUserIds, getProviderStats, getKycQueueStatsAdmin, getProviderById, createProvider, updateProvider, deleteProvider, socketEmitInternal, getActiveSubservices, releaseProviderAdmin, getDispatchHistory, getKitPurchases, getKitTracking, getKitPickups, updateKitPickupStatus, getSubscriptionPolicies, upsertSubscriptionPolicy, updateProviderSubscriptionAdmin, getSubscriptionDashboardStatsAdmin, getProviderAuditLogsAdmin, getWalletCenterStatsAdmin, searchProvidersInternal, getKitCollectionSettings, saveKitCollectionSettings, getPendingKitCollections, getKitCollectionHistory, confirmKitCollection } from '../controllers/provider/managementController';


import { dispatchToProviders, dispatchBatchToProviders, validateMultiSchedule } from '../controllers/dispatchController';
import { checkAssignEligibility, getAssignCandidates } from '../controllers/provider/adminAssignmentController';
import { travelEstimateInternal } from '../controllers/provider/travelEstimateController';
import { getOnboardingStarterKit, getOnboardingAccessories, quoteOnboarding, createOnboardingOrder, verifyOnboardingPayment, selectAccessPlan, skipOnboarding, getKitCollectionDetails } from '../controllers/provider/onboardingController';
import { createRechargeOrder, verifyRecharge, getWalletBalance, getWalletTransactions, getAdminWallets } from '../controllers/provider/walletController';
import { createInternalSettlement, updateBankDetails, getBankDetails, getEarningsPayouts, getMonthlyEarnings, remitCodDues, verifyCodRemittancePayment, getAdminSettlements, getPayoutHoldReport, processSettlementAction, getProviderDashboardAnalytics, releaseSettlementPayoutAdmin, createManualAdjustmentAdmin, batchProcessAdminSettlements, getAdminSettlementBatches, getAdminSettlementBatchDetail } from '../controllers/provider/settlementController';
import { getProviderEarningsSummary } from '../controllers/provider/earningsSummaryController';
import { getProviderDocuments } from '../controllers/provider/documentsController';
import { handleRazorpayPayoutWebhook } from '../controllers/payoutWebhookController';
import { requestPayout } from '../controllers/payoutController';
import { handleFundAccountValidationWebhook } from '../controllers/provider/fundAccountValidationController';
import { getCollectionVpa, submitCollectionVpa, refreshCollectionVpa, revokeCollectionVpa, resolveCollectionVpaInternal } from '../controllers/provider/collectionVpaController';
import { getLeadPackagesAdmin, createLeadPackageAdmin, updateLeadPackageAdmin, deleteLeadPackageAdmin, getActiveLeadPackages, createLeadPackagePurchaseOrder, verifyLeadPackagePayment, getProviderLeadBalanceAndHistory, getLeadPackageDashboardStatsAdmin, adminAdjustLeads } from '../controllers/provider/leadPackageController';
import { getDispatchSettingsAdmin, updateDispatchSettingsAdmin, getSubscriptionEnforcementAdmin, setSubscriptionEnforcementAdmin, getDispatchSettingsAuditAdmin } from '../controllers/provider/dispatchSettingsController';
import { getProviderDispatchPauseAdmin, setProviderDispatchPauseAdmin } from '../controllers/provider/dispatchPauseController';
import { getCategoryRulesAdmin, upsertCategoryRuleAdmin } from '../controllers/provider/categoryRulesController';
import { getProviderPersonalAnalytics, getAdminProviderPerformanceAnalytics } from '../controllers/provider/providerAnalyticsController';
import { createWalletAdjustmentAdmin, freezeWalletAdmin, unfreezeWalletAdmin, getWalletAuditLogsAdmin, approveHighValueAdjustmentAdmin } from '../controllers/provider/walletAuditController';
import {
  getReferralDashboardController,
  applyReferralCodeController,
  triggerFirstJobRewardController,
  getAdminCampaignsController,
  createAdminCampaignController,
  updateAdminCampaignController,
  duplicateAdminCampaignController,
  getAdminReferralAnalyticsController,
  getAdminReferralsListController,
  processFraudReviewController
} from '../controllers/provider/referralController';
import {
  getAdminCodSummary,
  getAdminCodDetails,
  sendCodReminderAdmin,
  requestCodDepositAdmin,
  recordCashDepositAdmin,
  getProviderCodStatus,
  payCodOnline,
  getNearestHubs,
  getProviderCodHistory,
  reevaluateCodStateInternal
} from '../controllers/provider/codController';

import { getDb } from '../config/db';

// ── Provider Refer & Earn Routes ───────────────────────────────────────────
router.get('/referral/dashboard',                  protect, providerOnly, getReferralDashboardController);
router.post('/referral/apply',                      protect, providerOnly, applyReferralCodeController);
router.post('/internal/referral/trigger-job-reward', internalAuth, triggerFirstJobRewardController);

// ── Admin Provider Referral Routes ──────────────────────────────────────────
// Referral campaigns and the referral audit are provider-surface reads/writes:
// they are gated on the canonical `providers:*` cells so the admin menu and
// the API agree on who may see them.
router.get('/admin/referrals/campaigns',             protect, admin, checkPermission('providers', 'view'), getAdminCampaignsController);
router.post('/admin/referrals/campaigns',            protect, admin, checkPermission('providers', 'update'), createAdminCampaignController);
router.put('/admin/referrals/campaigns/:id',        protect, admin, checkPermission('providers', 'update'), updateAdminCampaignController);
router.post('/admin/referrals/campaigns/:id/duplicate', protect, admin, checkPermission('providers', 'update'), duplicateAdminCampaignController);
router.get('/admin/referrals/analytics',             protect, admin, checkPermission('providers', 'view'), getAdminReferralAnalyticsController);
router.get('/admin/referrals/list',                  protect, admin, checkPermission('providers', 'view'), getAdminReferralsListController);
router.post('/admin/referrals/:id/fraud-review',     protect, admin, checkPermission('providers', 'update'), processFraudReviewController);

// ── Rate Limiters ─────────────────────────────────────────────────────────
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { RedisStore } from 'rate-limit-redis';
import { redisClient, isRedisHealthy } from '../services/socketService';
import { handleRazorpayProviderWebhook } from '../controllers/provider/webhookController';

const getSharedRateLimitStore = (prefix: string) => {
  if (redisClient) {
    try {
      return new RedisStore({
        // @ts-expect-error - ioredis sendCommand signature compatibility
        sendCommand: (...args: string[]) => redisClient.call(...args),
        prefix: `rl:${prefix}:`
      });
    } catch {
      return undefined;
    }
  }
  return undefined;
};

// Enforce distributed rate limiting policy:
// In production (or when ENFORCE_DISTRIBUTED_RATE_LIMIT=true), reject payment/lifecycle requests if Redis is unavailable.
// This prevents bypassing rate limits across multiple server instances (Server A, Server B, Server C).
const checkDistributedRateLimitingPolicy = (req: any, res: any, next: any) => {
  const isEnforced = process.env.NODE_ENV === 'production' || process.env.ENFORCE_DISTRIBUTED_RATE_LIMIT === 'true';
  if (!isRedisHealthy()) {
    if (isEnforced) {
      console.error(`[CRITICAL SECURITY ALERT] Redis rate limiter offline during ${req.method} ${req.originalUrl}. Fail-closed policy enforced.`);
      return res.status(503).json({
        success: false,
        code: 'DISTRIBUTED_SECURITY_DEGRADED',
        message: 'Security validation services are temporarily unavailable. Please try again in a few seconds.'
      });
    } else {
      console.warn(`[RATE-LIMIT WARNING] Redis offline during ${req.method} ${req.originalUrl}. Operating with per-instance fallback in dev mode.`);
    }
  }
  next();
};

const jobActionLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: process.env.NODE_ENV === 'test' ? 10000 : 60,
  keyGenerator: (req: any) => String(req.user?.id || req.user?._id || ipKeyGenerator(req.ip)),
  validate: false,
  message: 'Too many job actions, please try again after a minute'
});

// ponytail: rate limit financial endpoints — tighter window than job actions
const walletFinanceLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 3,
  validate: false,
  message: 'Too many financial requests, please try again after a minute'
});

// #8: admin money-moving endpoints share one limiter (keyed by admin id) — see middleware/adminFinanceLimiter

// Kit Order Creation: 5 requests / min / provider + IP (Distributed across instances via Redis)
const kitCreateOrderLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 5,
  store: getSharedRateLimitStore('kit-order'),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) => `${req.user?.id || 'anon'}_${ipKeyGenerator(req.ip)}`,
  validate: false,
  handler: (req: any, res: any) => {
    res.status(429).json({
      success: false,
      code: 'RATE_LIMITED',
      message: 'Too many requests. Please wait and try again.'
    });
  }
});

// Kit Payment Verification: 10 requests / min / provider + IP (Distributed across instances via Redis)
const kitVerifyPaymentLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  store: getSharedRateLimitStore('kit-verify'),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) => `${req.user?.id || 'anon'}_${ipKeyGenerator(req.ip)}`,
  validate: false,
  handler: (req: any, res: any) => {
    res.status(429).json({
      success: false,
      code: 'RATE_LIMITED',
      message: 'Too many requests. Please wait and try again.'
    });
  }
});

// Access Plan Activation: 10 requests / min / provider + IP (Distributed across instances via Redis)
const accessPlanLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  store: getSharedRateLimitStore('access-plan'),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) => `${req.user?.id || 'anon'}_${ipKeyGenerator(req.ip)}`,
  validate: false,
  handler: (req: any, res: any) => {
    res.status(429).json({
      success: false,
      code: 'RATE_LIMITED',
      message: 'Too many requests. Please wait and try again.'
    });
  }
});

// Admin Kit Confirmation: 30 requests / min / admin + IP (Distributed across instances via Redis)
const adminKitConfirmLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  store: getSharedRateLimitStore('admin-confirm'),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) => `${req.user?.id || 'anon'}_${ipKeyGenerator(req.ip)}`,
  validate: false,
  handler: (req: any, res: any) => {
    res.status(429).json({
      success: false,
      code: 'RATE_LIMITED',
      message: 'Too many requests. Please wait and try again.'
    });
  }
});

// Settlement & Analytics routes
router.get('/dashboard-analytics',           protect, providerOnly, getProviderDashboardAnalytics);
router.get('/documents',                     protect, providerOnly, getProviderDocuments);
router.get('/bank-details',                  protect, providerOnly, getBankDetails);
router.post('/bank-details',                 protect, providerOnly, updateBankDetails);
// Customer-facing collection VPA (deliberately separate from the payout bank account)
router.get('/collection-vpa',                protect, providerOnly, getCollectionVpa);
router.post('/collection-vpa',               protect, providerOnly, submitCollectionVpa);
router.post('/collection-vpa/refresh',       protect, providerOnly, refreshCollectionVpa);
router.delete('/collection-vpa',             protect, providerOnly, revokeCollectionVpa);
router.get('/earnings-payouts',              protect, providerOnly, getEarningsPayouts);
router.get('/earnings/monthly',              protect, providerOnly, getMonthlyEarnings);
router.post('/wallet/remit-cod',             protect, providerOnly, remitCodDues);
router.get('/admin/settlements',             protect, admin, checkPermission('payouts', 'view'),   getAdminSettlements);
// Bank-verification payout holds (migration 082). Declared next to the other
// admin settlement reads so no `/admin/:id` mount can shadow it.
router.get('/admin/payout-holds',            protect, admin, checkPermission('payouts', 'view'),   getPayoutHoldReport);
// Provider earnings read surface (Phase 1): granular finance read key, NOT
// payouts:view — a read-only finance admin sees earnings without payout access.
router.get('/admin/earnings-summary',        protect, admin, checkPermission('finance', 'provider_earnings_view'), getProviderEarningsSummary);
router.post('/admin/settlements/:id/action', protect, admin, checkPermission('payouts', 'update'), processSettlementAction);
// Settlement batches: the durable record of every payout run (migration 052).
// Declared before `/admin/settlements/:id/action` cannot be an issue (different
// prefix) but keeping the reads together makes the finance surface obvious.
router.get('/admin/settlement-batches',      protect, admin, checkPermission('payouts', 'view'),   getAdminSettlementBatches);
router.get('/admin/settlement-batches/:id',  protect, admin, checkPermission('payouts', 'view'),   getAdminSettlementBatchDetail);
router.post('/admin/adjustments',             protect, admin, checkPermission('wallet', 'credit_wallet'), adminFinanceLimiter, createManualAdjustmentAdmin);

// ── Subscription & Wallet Center Admin Routes ───────────────────────────────
// Reads are gated on the canonical cell for each surface: `subscription:view`
// for the subscription screens, `wallet:view` for the wallet centre. The
// coarse `admin` guard alone let every sub-role read every one of them.
router.get('/admin/subscription-policies',             protect, admin, checkPermission('subscription', 'view'), getSubscriptionPolicies);
router.post('/admin/subscription-policies',            protect, admin, checkPermission('subscription', 'update'), adminFinanceLimiter, upsertSubscriptionPolicy);
router.post('/admin/:id/subscription',                 protect, admin, checkPermission('subscription', 'update'), adminFinanceLimiter, updateProviderSubscriptionAdmin);
router.get('/admin/subscription-stats',                protect, admin, checkPermission('subscription', 'view'), getSubscriptionDashboardStatsAdmin);
router.get('/admin/subscription-audit-logs',           protect, admin, checkPermission('subscription', 'view'), getProviderAuditLogsAdmin);
router.get('/admin/:providerId/subscription-audit-logs', protect, admin, checkPermission('subscription', 'view'), getProviderAuditLogsAdmin);
router.get('/admin/wallet-center-stats',               protect, admin, checkPermission('wallet', 'view'), getWalletCenterStatsAdmin);

// ── Lead Package Management & Purchase Routes ──────────────────────────────
// Lead packages are bought with provider wallet balances, so they are a
// provider surface: `providers:view` to read, `providers:update` to change.
router.get('/admin/lead-packages',                     protect, admin, checkPermission('providers', 'view'), getLeadPackagesAdmin);
router.post('/admin/lead-packages',                    protect, admin, checkPermission('providers', 'update'), createLeadPackageAdmin);
router.put('/admin/lead-packages/:id',                 protect, admin, checkPermission('providers', 'update'), updateLeadPackageAdmin);
router.delete('/admin/lead-packages/:id',              protect, admin, checkPermission('providers', 'update'), deleteLeadPackageAdmin);
router.get('/admin/lead-packages/stats',               protect, admin, checkPermission('providers', 'view'), getLeadPackageDashboardStatsAdmin);
router.post('/admin/lead-packages/adjust',              protect, admin, checkPermission('providers', 'update'), adminAdjustLeads);

// ── Dispatch Settings & Load Balancing Admin Routes ────────────────────────
router.get('/admin/dispatch-settings',                 protect, admin, checkPermission('providers', 'view'), getDispatchSettingsAdmin);
router.post('/admin/dispatch-settings',                protect, admin, checkPermission('providers', 'update'), updateDispatchSettingsAdmin);

// ── Subscription Eligibility Enforcement (Pause / Resume) ─────────────────
//
// Pausing skips only the "insufficient wallet balance / lead-fee eligibility"
// gate. It does not touch wallet accounting and does not lift an
// account-level freeze (is_wallet_blocked).
//
// Changing the state requires `providers:update` (operations_admin and
// super_admin); reading it requires `providers:view`.
router.get('/admin/subscription-enforcement',          protect, admin, checkPermission('providers', 'view'), getSubscriptionEnforcementAdmin);
router.post('/admin/subscription-enforcement',         protect, admin, checkPermission('providers', 'update'), setSubscriptionEnforcementAdmin);
router.get('/admin/dispatch-settings/audit',           protect, admin, checkPermission('providers', 'view'), getDispatchSettingsAuditAdmin);

// ── Per-partner dispatch eligibility pause ──────────────────────────────────
//
// Pausing ONE partner stops new dispatch for that partner only. It does not
// touch their bookings, wallet, payouts or app access, and it is independent
// of the global subscription-eligibility switch above.
//
// Changing the state requires providers:update (operations_admin) OR
// subscription:update (finance_admin): the switch lives on the subscription
// screen that finance owns, but it is an operational dispatch control.
router.get('/admin/dispatch-paused',                    protect, admin, checkPermission('providers', 'view'), getProviderDispatchPauseAdmin);
router.get('/admin/:id/dispatch-pause',                protect, admin, checkPermission('providers', 'view'), getProviderDispatchPauseAdmin);
router.post('/admin/:id/dispatch-pause',               protect, admin, checkAnyPermission([['providers', 'update'], ['subscription', 'update']]), setProviderDispatchPauseAdmin);

// ── Category Dispatch Rules Admin Routes ───────────────────────────────────
// Category capacity rules are a catalogue of categories, so they carry the
// `catalog:*` cells (the admin menu shows them under Catalog).
router.get('/admin/category-rules',                    protect, admin, checkPermission('catalog', 'view'), getCategoryRulesAdmin);
router.post('/admin/category-rules',                   protect, admin, checkPermission('catalog', 'update'), upsertCategoryRuleAdmin);
router.get('/admin/performance-analytics',             protect, admin, checkPermission('providers', 'view'), getAdminProviderPerformanceAnalytics);

// ── Enterprise Wallet Security & Audit Admin Routes ───────────────────────
router.post('/admin/wallet-adjustment',                protect, admin, checkPermission('wallet', 'credit_wallet'), adminFinanceLimiter, createWalletAdjustmentAdmin);
router.post('/admin/freeze-wallet',                   protect, admin, checkPermission('wallet', 'freeze_wallet'), adminFinanceLimiter, freezeWalletAdmin);
router.post('/admin/unfreeze-wallet',                 protect, admin, checkPermission('wallet', 'unfreeze_wallet'), adminFinanceLimiter, unfreezeWalletAdmin);
router.get('/admin/wallet-audit-logs',                 protect, admin, checkPermission('wallet', 'view'), getWalletAuditLogsAdmin);
router.post('/admin/approve-wallet-adjustment/:auditLogId', protect, admin, checkPermission('wallet', 'approve_high_value'), adminFinanceLimiter, approveHighValueAdjustmentAdmin);

// ── Provider Personal Analytics & Shop Routes ──────────────────────────────
router.get('/personal-analytics',                      protect, providerOnly, getProviderPersonalAnalytics);
router.get('/lead-packages',                           protect, providerOnly, getActiveLeadPackages);
router.post('/lead-packages/purchase',                 protect, providerOnly, walletFinanceLimiter, createLeadPackagePurchaseOrder);
router.post('/lead-packages/verify',                   protect, providerOnly, walletFinanceLimiter, verifyLeadPackagePayment);
router.get('/lead-balance',                            protect, providerOnly, getProviderLeadBalanceAndHistory);

import { reconcileMissingSettlements } from '../utils/settlementReconciliation';

router.post('/internal/reconcile-settlements', internalAuth, async (req, res) => {
  try {
    const result = await reconcileMissingSettlements();
    res.json({ success: true, result });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});
router.post('/admin/reconcile-settlements', protect, admin, checkPermission('payouts', 'update'), async (req, res) => {
  try {
    const result = await reconcileMissingSettlements();
    res.json({ success: true, result });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});
router.post('/internal/dispatch',       internalAuth, dispatchToProviders);
router.post('/internal/dispatch-batch', internalAuth, dispatchBatchToProviders);
router.post('/internal/assign-eligibility', internalAuth, checkAssignEligibility);
router.post('/internal/assign-candidates',  internalAuth, getAssignCandidates);
router.post('/internal/travel-estimate',    internalAuth, travelEstimateInternal);
router.post('/internal/release',        internalAuth, releaseProviderInternal);
router.post('/internal/settlements/create', internalAuth, createInternalSettlement);
router.post('/internal/collection-vpa/resolve', internalAuth, resolveCollectionVpaInternal);
router.post('/internal/cod/reevaluate', internalAuth, reevaluateCodStateInternal);
router.post('/socket-emit',             internalAuth, socketEmitInternal);
router.post('/batch',                   internalAuth, getProvidersBatch);
router.post('/by-user-ids',             internalAuth, getProvidersByUserIds);
router.post('/internal/search',         internalAuth, searchProvidersInternal);
router.post('/internal/active-subservices', internalAuth, getActiveSubservices);
router.get('/stats',                    internalAuth, getProviderStats);
// ── Public endpoints ──────────────────────────────────────────────────────────
if (process.env.NODE_ENV === 'development') {
  // Development-only raw dumps. They bypass every repository filter and
  // return whole rows, so they carry a matrix cell as well as the admin
  // guard: `providers:view` is held by operations_admin, support_admin and
  // super_admin, and by nobody else.
  router.get('/dump-ps', protect, admin, checkPermission('providers', 'view'), async (req, res) => {
    const psList = await getDb().query(`SELECT * FROM provider.provider_services LIMIT 100`);
    res.json(psList.rows);
  });

  router.get('/debug-jobrequests', protect, admin, checkPermission('providers', 'view'), async (req, res) => {
    const docs = await getDb().query(`SELECT * FROM provider.job_requests ORDER BY created_at DESC LIMIT 10`);
    res.json(docs.rows);
  });
}
router.get('/check-availability',       checkProviderAvailability);
router.post('/internal/validate-multi-schedule', internalAuth, validateMultiSchedule);
router.post('/validate-multi-schedule',          validateMultiSchedule);

router.get('/me',                       protect, providerOnly, getMyProviderProfile);
router.put('/me',                       protect, providerOnly, updateMyProviderProfile);
router.post('/me/submit',               protect, providerOnly, submitForReview);


router.get('/job-requests',                             protect, providerOnly, getMyJobRequests);
router.post('/job-requests/:id/accept',                protect, providerOnly, checkKitApproval, jobActionLimiter, acceptJobRequest);
router.post('/job-requests/:id/reject',                protect, providerOnly, checkKitApproval, jobActionLimiter, rejectJobRequest);
router.post('/job-requests/:bookingId/confirm-ready',         protect, providerOnly, confirmReady);
router.post('/job-requests/:bookingId/request-cancellation', protect, providerOnly, requestCancellation);
router.post('/location/update',        protect, providerOnly, updateProviderLocationHttp);
router.patch('/live-location',        protect, providerOnly, updateLiveLocation);
router.put('/availability',           protect, providerOnly, updateMyAvailability);

router.get('/onboarding/starter-kit',      protect, providerOnly, getOnboardingStarterKit);
router.get('/onboarding/accessories',      protect, providerOnly, getOnboardingAccessories);
router.post('/onboarding/quote',           protect, providerOnly, checkDistributedRateLimitingPolicy, kitCreateOrderLimiter, quoteOnboarding);
router.post('/onboarding/create-order',    protect, providerOnly, checkDistributedRateLimitingPolicy, kitCreateOrderLimiter, createOnboardingOrder);
router.post('/onboarding/verify-payment',  protect, providerOnly, checkDistributedRateLimitingPolicy, kitVerifyPaymentLimiter, verifyOnboardingPayment);
router.get('/onboarding/kit-collection',   protect, providerOnly, getKitCollectionDetails);
router.get('/kit-collection-details',      protect, providerOnly, getKitCollectionDetails);
router.post('/access-plan',                 protect, providerOnly, checkDistributedRateLimitingPolicy, accessPlanLimiter, selectAccessPlan);
router.post('/onboarding/access-plan',      protect, providerOnly, checkDistributedRateLimitingPolicy, accessPlanLimiter, selectAccessPlan);
// Wallet routes
router.post('/wallet/recharge/create-order', protect, providerOnly, walletFinanceLimiter, createRechargeOrder);
router.post('/wallet/recharge/verify',       protect, providerOnly, walletFinanceLimiter, verifyRecharge);
router.get('/wallet/balance',                protect, providerOnly, getWalletBalance);
router.get('/wallet/transactions',           protect, providerOnly, getWalletTransactions);
// Wallet withdrawal to bank: validates ownership + available balance, creates payout, debits ledger
router.post('/wallet/withdraw',              protect, providerOnly, walletFinanceLimiter, requestPayout);
router.get('/admin/wallets',                 protect, admin, checkPermission('wallet', 'view'), getAdminWallets);

// Settlement & Analytics routes
router.get('/dashboard-analytics',           protect, providerOnly, getProviderDashboardAnalytics);
router.post('/bank-details',                 protect, providerOnly, updateBankDetails);
router.get('/earnings-payouts',              protect, providerOnly, getEarningsPayouts);
router.get('/earnings/monthly',              protect, providerOnly, getMonthlyEarnings);
router.post('/wallet/remit-cod',             protect, providerOnly, remitCodDues);
router.post('/wallet/remit-cod/verify',      protect, providerOnly, verifyCodRemittancePayment);
router.get('/admin/settlements',             protect, admin, checkPermission('payouts', 'view'),   getAdminSettlements);
router.post('/admin/settlements/:id/action', protect, admin, checkPermission('payouts', 'update'), processSettlementAction);
router.post('/admin/settlements/:id/release-payout', protect, admin, checkPermission('payouts', 'update'), adminFinanceLimiter, releaseSettlementPayoutAdmin);
router.post('/admin/settlements/batch-payout', protect, admin, checkPermission('payouts', 'update'), batchProcessAdminSettlements);
router.post('/webhooks/razorpay-payouts',                    handleRazorpayPayoutWebhook);
router.post('/webhooks/razorpay-fund-account-validation',    handleFundAccountValidationWebhook);
router.post('/webhooks/razorpay',                            handleRazorpayProviderWebhook);
router.post('/onboarding/webhook',                           handleRazorpayProviderWebhook);

// ── Enterprise COD Collection Workflow Routes ─────────────────────────────
router.get('/admin/cod-summary',                     protect, admin, checkPermission('payments', 'view'), getAdminCodSummary);
router.get('/admin/cod-details/:id',                 protect, admin, checkPermission('payments', 'view'), getAdminCodDetails);
router.post('/admin/send-cod-reminder/:id',          protect, admin, checkPermission('payments', 'update'), sendCodReminderAdmin);
router.post('/admin/request-cod-deposit/:id',        protect, admin, checkPermission('payments', 'update'), requestCodDepositAdmin);
router.post('/admin/record-cash-deposit/:id',        protect, admin, checkPermission('payments', 'update'), recordCashDepositAdmin);

router.get('/cod-status',                            protect, providerOnly, getProviderCodStatus);
router.post('/cod/pay-online',                       protect, providerOnly, payCodOnline);
router.get('/hubs',                                  protect, providerOnly, getNearestHubs);
router.get('/cod-history',                           protect, providerOnly, getProviderCodHistory);

router.get('/admin/kyc-queue-stats',                   protect, admin, checkPermission('providers', 'view'), getKycQueueStatsAdmin);
router.get('/admin/live-providers',    protect, admin, checkPermission('providers', 'view'), getLiveProvidersAdmin);
router.get('/admin/nearest-providers', protect, admin, checkPermission('providers', 'view'), getNearestProvidersAdmin);

router.get('/',                       protect, admin, checkPermission('providers', 'view'), getProviders);
router.get('/kit-purchases',          protect, admin, checkPermission('providers', 'view'), getKitPurchases);
router.get('/kit-tracking',           protect, admin, checkPermission('providers', 'view'), getKitTracking);
router.get('/kit-pickups',            protect, admin, checkPermission('providers', 'view'), getKitPickups);
router.put('/kit-pickups/:id/fulfillment', protect, admin, checkPermission('providers', 'update'), updateKitPickupStatus);
router.get('/admin/kit-collection/settings', protect, admin, checkPermission('providers', 'view'), getKitCollectionSettings);
router.put('/admin/kit-collection/settings', protect, admin, checkPermission('providers', 'update'), saveKitCollectionSettings);
router.get('/admin/kit-collection/pending',  protect, admin, checkPermission('providers', 'view'), getPendingKitCollections);
router.get('/admin/kit-collection/history',  protect, admin, checkPermission('providers', 'view'), getKitCollectionHistory);
router.post('/admin/kit-collection/confirm', protect, admin, checkPermission('providers', 'update'), checkDistributedRateLimitingPolicy, adminKitConfirmLimiter, confirmKitCollection);
router.get('/:id',                    protect, admin, checkPermission('providers', 'view'), getProviderById);
router.post('/',                      protect, admin, checkPermission('providers', 'update'), createProvider);
router.put('/:id',                    protect, admin, checkPermission('providers', 'update'), updateProvider);
router.post('/:id/verification-action', protect, admin, checkPermission('providers', 'update'), processVerificationAction);
router.get('/:id/verification-actions', protect, admin, checkPermission('providers', 'view'), getVerificationActions);
router.post('/:id/release',           protect, admin, checkPermission('providers', 'release'), releaseProviderAdmin);
router.get('/dispatch-history/:bookingId', protect, admin, checkPermission('providers', 'view'), getDispatchHistory);
router.delete('/:id',                 protect, admin, checkPermission('providers', 'update'), deleteProvider);

export default router;

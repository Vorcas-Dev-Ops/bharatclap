import express from 'express';
import { protect, maskingAdmin } from '../middleware/authMiddleware';
import { validate } from '../middleware/validate';
import { clickToCallLimiter, telephonyWebhookLimiter } from '../middleware/rateLimit';
import { blockSessionSchema, addVirtualNumberSchema, virtualNumberStatusSchema } from '../utils/masking.validators';
import * as ctrl from '../controllers/masking.controller';

const router = express.Router();

// ─── App API ────────────────────────────────────────────────────────────────
// Sessions are opened/cancelled by booking-service through the internal
// endpoints (/internal/masking/sessions), so no session-mutating endpoint is
// exposed to apps here.
router.get('/bookings/:id/masking', protect, ctrl.getMaskingInfo);
router.post('/bookings/:id/call', protect, clickToCallLimiter, ctrl.clickToCall);

// ─── Telephony Webhooks ─────────────────────────────────────────────────────
// Reachable only via the gateway under /api/masking (rate limited there).
// Authentication is enforced in the providers (fail-closed webhook secret).
router.post('/webhooks/telephony/incoming', telephonyWebhookLimiter, ctrl.incomingCallWebhook);
router.post('/webhooks/telephony/call-status', telephonyWebhookLimiter, ctrl.callStatusWebhook);

// ─── Admin Endpoints ────────────────────────────────────────────────────────
router.get('/admin/masking/sessions', protect, maskingAdmin, ctrl.adminListSessions);
router.get('/admin/masking/calls', protect, maskingAdmin, ctrl.adminListCalls);
router.post(
  '/admin/masking/sessions/:id/block',
  protect,
  maskingAdmin,
  validate(blockSessionSchema),
  ctrl.adminBlockSession
);

// Virtual number pool management (dial-in)
router.get('/admin/masking/numbers', protect, maskingAdmin, ctrl.adminListVirtualNumbers);
router.post(
  '/admin/masking/numbers',
  protect,
  maskingAdmin,
  validate(addVirtualNumberSchema),
  ctrl.adminAddVirtualNumber
);
router.post(
  '/admin/masking/numbers/:id/status',
  protect,
  maskingAdmin,
  validate(virtualNumberStatusSchema),
  ctrl.adminSetVirtualNumberStatus
);

export default router;

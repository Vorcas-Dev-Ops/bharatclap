import express from 'express';
import { protect } from '../../middleware/authMiddleware';
import { validate } from '../../middleware/validate';
import { blockSessionSchema, addVirtualNumberSchema, virtualNumberStatusSchema } from './masking.validators';
import * as ctrl from './masking.controller';

const router = express.Router();

// Masking operations are run by support/operations staff too, not just
// 'admin'/'super_admin' — mirrors the gateway's ADMIN_ROLES list.
const ADMIN_MASKING_ROLES = ['admin', 'super_admin', 'operations_admin', 'support_admin'];
const maskingAdmin = (req: any, res: any, next: any): void => {
  const role = (req.user?.role || '').toLowerCase();
  if (ADMIN_MASKING_ROLES.includes(role)) {
    return next();
  }
  res.status(403).json({ success: false, message: 'Not authorized for masking administration' });
};

// ─── App API ────────────────────────────────────────────────────────────────
// Sessions are opened/cancelled in-process by the booking lifecycle hooks
// (assign/unassign/cancel), so no session-mutating endpoint is exposed here.
router.get('/bookings/:id/masking', protect, ctrl.getMaskingInfo);
router.post('/bookings/:id/call', protect, ctrl.clickToCall);

// ─── Telephony Webhooks ─────────────────────────────────────────────────────
// Reachable only via the gateway under /api/masking (rate limited there).
// Authentication is enforced in the providers (fail-closed webhook secret).
router.post('/webhooks/telephony/incoming', ctrl.incomingCallWebhook);
router.post('/webhooks/telephony/call-status', ctrl.callStatusWebhook);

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

// Virtual number pool management (Phase B dial-in)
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

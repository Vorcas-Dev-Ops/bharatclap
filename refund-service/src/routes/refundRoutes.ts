import { Router } from 'express';
import {
  getStats,
  getPending,
  getPolicies,
  updatePolicy,
  processAction,
  getAuditLogs,
  getFinanceRefundSummary,
  getFinanceRefundState,
} from '../controllers/refundAdminController';

import { handleRazorpayRefundWebhook } from '../controllers/webhookController';
import { getMyBookingRefunds } from '../controllers/customerRefundController';
import { evaluateRefund } from '../controllers/refundEvaluationController';
import { protect, checkPermission, internalAuth } from '../middleware/authMiddleware';

const router = Router();

// Webhook endpoint (Signature verified)
router.post('/webhook', handleRazorpayRefundWebhook);

// Internal service RPC
router.post('/internal/evaluate', internalAuth, evaluateRefund);

// Customer read surface. Canonical refund rows, scoped to the booking customer.
router.get('/booking/:bookingId', protect, getMyBookingRefunds);

// Admin-only management endpoints — every route is gated on an explicit
// `resource:action` from the canonical matrix (F4). Role alone is not enough.
router.get('/stats', protect, checkPermission('refunds', 'view'), getStats);
// Finance & Revenue read surface (Phase 1): date-scoped completed/pending refund
// totals on the completion basis, gated by its own granular finance read key.
router.get('/admin/finance-summary', protect, checkPermission('finance', 'revenue_view'), getFinanceRefundSummary);
router.get('/admin/finance-refund-state', protect, checkPermission('finance', 'transactions_view'), getFinanceRefundState);
router.get('/pending', protect, checkPermission('refunds', 'view'), getPending);
router.get('/policies', protect, checkPermission('refunds', 'view'), getPolicies);
router.put('/policies', protect, checkPermission('refunds', 'update'), updatePolicy);
// approve and reject are two outcomes of one financial decision, so both need
// `refunds:approve`; every matrix row that grants one also grants the other.
router.post('/:id/action', protect, checkPermission('refunds', 'approve'), processAction);
router.get('/audit', protect, checkPermission('refunds', 'view'), getAuditLogs);

export default router;

import express from 'express';
import { processPayment, getPaymentByBooking, getAllPayments, getMyPayments, createRazorpayOrder, verifyRazorpayPayment, linkBookingToPayment, getPaymentForVerification, getPaymentByBookingInternal, handleRazorpayWebhook, retryPaymentLinkAdmin, createCollectionLink, getAuthoritativeRevenueMetrics, getPaymentStats } from '../controllers/paymentController';
import { runDailyReconciliation, runMonthlyClosing, getCodOverview, getFinanceExceptions } from '../controllers/financeReconciliationController';
import { getFinanceCollections, getFinanceCaptureState } from '../controllers/financeCollectionsController';
import { protect, admin, checkPermission, internalAuth } from '../middleware/authMiddleware';
import { validate, createRazorpayOrderSchema, verifyRazorpayPaymentSchema } from '../middleware/validate';

import {
  generateBookingQr,
  customerConfirmUpi,
  providerConfirmUpi,
  verifyCollection,
  initiateCashFallback,
  customerConfirmCash,
  providerConfirmCash,
  getActiveCollection,
  getProviderPendingRemittances,
  submitCashRemittance,
  getProviderCollectionHistory,
  raisePaymentDispute,
} from '../controllers/providerCollectionController';

import {
  getAdminProviderCollections,
  getAdminCollectionMetrics,
  reconcileCashRemittance,
  resolvePaymentDispute,
} from '../controllers/adminCollectionController';
import {
  createRazorpayBookingQr,
  getRazorpayQrStatus,
  handleRazorpayQrWebhook,
  getAdminQrReconciliation,
} from '../controllers/razorpayQrController';

const router = express.Router();

// Authoritative Revenue Metrics Route
router.get('/admin/revenue-metrics', protect, admin, checkPermission('payments', 'view'), getAuthoritativeRevenueMetrics);

// Finance & Revenue read surface (Phase 1): date-scoped captured collections +
// gateway-fee expense, gated by its own granular finance read key.
router.get('/admin/finance-collections', protect, admin, checkPermission('finance', 'revenue_view'), getFinanceCollections);
// Per-booking capture state, batched — merged by the admin BFF (never a
// booking-service join to payment.*).
router.get('/admin/finance-capture-state', protect, admin, checkPermission('finance', 'transactions_view'), getFinanceCaptureState);

// Aggregate dashboard stats (whole dataset)
router.get('/admin/stats', protect, admin, checkPermission('payments', 'view'), getPaymentStats);

// Dynamic Amount-Specific Razorpay UPI QR Routes
router.post('/razorpay-qr/create', protect, createRazorpayBookingQr);
router.get('/razorpay-qr/status/:bookingId', protect, getRazorpayQrStatus);
router.post('/razorpay-qr/webhook', handleRazorpayQrWebhook);
router.get('/admin/payments/razorpay-qr/reconciliation', protect, admin, checkPermission('payments', 'view'), getAdminQrReconciliation);

// Provider Collection & UPI QR Routes
router.post('/provider-collection/qr', protect, generateBookingQr);
router.post('/provider-collection/customer-confirm', protect, customerConfirmUpi);
router.post('/provider-collection/provider-confirm', protect, providerConfirmUpi);
router.post('/provider-collection/verify', protect, admin, checkPermission('payments', 'update'), verifyCollection);

// Emergency Cash Fallback Routes
router.post('/provider-collection/cash', protect, initiateCashFallback);
router.post('/provider-collection/cash/customer-confirm', protect, customerConfirmCash);
router.post('/provider-collection/cash/provider-confirm', protect, providerConfirmCash);
router.get('/provider-collection/cash/pending-remittance', protect, getProviderPendingRemittances);
router.post('/provider-collection/cash/remit', protect, submitCashRemittance);
// The dual-confirmation flow is unreachable unless a party can discover the
// collection that is still waiting on them.
router.get('/provider-collection/active', protect, getActiveCollection);
router.get('/provider-collection/history', protect, getProviderCollectionHistory);
router.post('/provider-collection/dispute', protect, raisePaymentDispute);

// Admin Collection & Finance Dashboard Routes
router.get('/admin/provider-collections', protect, admin, checkPermission('payments', 'view'), getAdminProviderCollections);
router.get('/admin/dashboard-metrics', protect, admin, checkPermission('payments', 'view'), getAdminCollectionMetrics);
router.post('/admin/cash-remittance/reconcile', protect, admin, checkPermission('payments', 'update'), reconcileCashRemittance);
router.post('/admin/disputes/:id/resolve', protect, admin, checkPermission('payments', 'update'), resolvePaymentDispute);

router.get('/my', protect, getMyPayments);

// Razorpay routes
router.post('/create-order', protect, validate(createRazorpayOrderSchema), createRazorpayOrder);
router.post('/verify', protect, validate(verifyRazorpayPaymentSchema), verifyRazorpayPayment);
router.post('/webhook', handleRazorpayWebhook);

// Reconciliation & Finance Dashboard routes
router.get('/reconciliation/daily', protect, admin, checkPermission('payments', 'view'), runDailyReconciliation);
router.post('/reconciliation/monthly-closing', protect, admin, checkPermission('payments', 'update'), runMonthlyClosing);
router.get('/cod/overview', protect, admin, checkPermission('payments', 'view'), getCodOverview);
router.get('/exceptions', protect, admin, checkPermission('payments', 'view'), getFinanceExceptions);

// Admin routes
router.post('/:id/retry-link', protect, admin, checkPermission('payments', 'update'), retryPaymentLinkAdmin);

// Internal routes
router.post('/internal/link', internalAuth, linkBookingToPayment);
router.get('/internal/verify/:id', internalAuth, getPaymentForVerification);
// refund-service evaluates refunds from a booking id; the /:bookingId read below
// needs a user JWT, so internal callers use this one.
router.get('/internal/by-booking/:bookingId', internalAuth, getPaymentByBookingInternal);
router.post('/create-collection-link', internalAuth, createCollectionLink);

router.route('/')
  .get(protect, admin, checkPermission('payments', 'view'), getAllPayments)
  // Direct capture is retired: the controller answers 410 instead of creating a
  // Captured row from a client-supplied amount.
  .post(protect, admin, checkPermission('payments', 'update'), processPayment);

router.get('/:bookingId', protect, getPaymentByBooking);

// Internal: called by refund-service outbox poller (Defect J fix)
router.post('/internal/refund-sync', internalAuth, async (req: any, res: any) => {
  try {
    const refund_event_id = req.body.refund_event_id || req.body.refundEventId || req.body.refundId;
    const booking_id = req.body.booking_id || req.body.bookingId;
    const refund_amount = req.body.refund_amount || req.body.refundAmount;
    const refund_type = req.body.refund_type || req.body.refundType || 'full';

    if (!refund_event_id || !booking_id) {
      res.status(400).json({ success: false, message: 'refund_event_id and booking_id required' });
      return;
    }
    const { getDb } = await import('../config/db');
    const pool = getDb();
    const paymentStatus = refund_type === 'full' ? 'Refunded' : 'Partially Refunded';
    await pool.query(
      `UPDATE payment.payments
       SET status = $1, refund_notes = COALESCE(refund_notes, '') || $2,
           updated_at = NOW()
       WHERE booking_id::text = $3
         AND status != $1`,
      [paymentStatus, `\nRefund ${refund_event_id}: ₹${refund_amount}`, String(booking_id)]
    );
    res.json({ success: true });
  } catch (err: any) {
    console.error('[PAYMENT_SERVICE] refund-sync failed:', err);
    res.status(500).json({ success: false, message: 'Refund sync failed' });
  }
});

export default router;

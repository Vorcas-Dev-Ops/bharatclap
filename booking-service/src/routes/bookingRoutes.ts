import express from 'express';
import axios from 'axios';
import { BookingRepository } from '../repositories/bookingRepository';
import { getDb } from '../config/db';
import { createBooking } from '../controllers/booking/createController';
import { getAllBookings, getMyBookings, getBookingById, getBookingsBatch, getProviderBookingStats, getProviderBookingStatsBatch, getBookingsByUserId, getBookingsByProvider, getBookingActivity, checkAvailability, getCompletedUnsettledBookings } from '../controllers/booking/queryController';
import { updateBookingStatus, assignProviderInternal, unassignProviderInternal, cancelBooking, getActiveBookingByProvider, updatePaymentStatusInternal, rescheduleBooking } from '../controllers/booking/lifecycleController';
import { adminAssignProvider, adminReassignProvider, bookingAssignCandidates } from '../controllers/booking/adminAssignmentController';
import { getAdminBookingPayments } from '../controllers/booking/adminBookingPaymentsController';
import { updateOrderDescription } from '../controllers/booking/orderDescriptionController';
import { getBookingBill } from '../controllers/booking/billController';
import { getCustomerActiveBookingCount, getProviderActiveBookingCount } from '../controllers/booking/deletionObligationController';
import { createReleaseRequest, listReleaseRequests, resolveReleaseRequest } from '../controllers/booking/releaseRequestController';
import { startService, verifyStartOtp, finishService, verifyEndOtp, verifyBookingOtp, resendOtp } from '../controllers/booking/otpController';
import { recordFaceVerification } from '../controllers/booking/faceVerificationController';
import { validateProviderArrival } from '../controllers/providerJobExecutionController';
import { handleCustomerCancellation, getCancellationPolicy } from '../controllers/customerCancellationController';
import { protect, admin, checkPermission } from '../middleware/authMiddleware';
import { internalAuth } from '../middleware/internalAuth';
import {
  bookingCreateLimiter,
  bookingOtpLimiter,
  availabilityLimiter,
  amendmentLimiter,
} from '../middleware/rateLimit';
import { validate, createBookingSchema } from '../middleware/validate';
import { extendRequestSchema, additionalWorkRequestSchema, recurringPlanSchema } from '../middleware/validate';

import { getInternalServiceKey } from '@bharatclap/shared';
const AUTH_URL = process.env.AUTH_SERVICE_URL || 'http://127.0.0.1:5001';
const PROV_URL = process.env.PROVIDER_SERVICE_URL || 'http://127.0.0.1:5003';
const getInternalKey = getInternalServiceKey;


import { validateSchedule } from '../controllers/booking/scheduleValidationController';
import { listSlotHolds, releaseSlotHold, finalizeSlotHold } from '../controllers/booking/slotHoldController';
import {
  createRecurringPlan,
  validateRecurringPlan,
  listRecurringPlans,
  getMyRecurringPlans,
  getRecurringPlan,
  getRecurringPlanRuns,
  pauseRecurringPlan,
  resumeRecurringPlan,
  cancelRecurringPlan,
  confirmRecurringRunPrice,
  declineRecurringRunPrice,
} from '../controllers/booking/recurringPlanController';
import {
  requestExtend,
  quoteExtend,
  rejectExtend,
  approveExtend,
  declineExtend,
  requestAdditionalWork,
  quoteAdditionalWork,
  rejectAdditionalWork,
  approveAdditionalWork,
  declineAdditionalWork,
  getPendingAmendments,
  getAmendmentHistory,
  getAmendmentPaymentStatus,
  internalAmendmentPaymentConfirmed,
} from '../controllers/booking/amendmentController';
import {
  requestScopeChange,
  quoteScopeChange,
  rejectScopeChange,
  declineScopeChange,
  approveScopeChange,
} from '../controllers/booking/scopeChangeController';
import {
  requestReschedule,
  approveReschedule,
  declineReschedule,
} from '../controllers/booking/rescheduleController';

const router = express.Router();

router.post('/validate-schedule', protect, validateSchedule);
router.post('/check-availability', availabilityLimiter, checkAvailability);

router.route('/')
  .post(protect, bookingCreateLimiter, validate(createBookingSchema), createBooking)
  .get(protect, admin, checkPermission('bookings', 'view'), getAllBookings);

if (process.env.NODE_ENV === 'development') {
  router.post('/debug-redispatch', protect, admin, checkPermission('bookings', 'update'), async (req, res) => {
    const { booking_id } = req.body;
    const booking = await BookingRepository.findByBookingId(booking_id);
    if (!booking) { res.status(404).json({ error: 'Booking not found' }); return; }

    try {
      const addrRes = await axios.post(`${AUTH_URL}/api/address/batch`, { ids: [String(booking.address_id)] }, { headers: { 'x-internal-service-key': getInternalKey() } });
      const address = addrRes.data?.[0];
      if (!address) { res.json({ error: 'Address not found', address_id: booking.address_id }); return; }

      const dispRes = await axios.post(`${PROV_URL}/api/providers/internal/dispatch-batch`, {
        bookings: [booking],
        address
      }, { headers: { 'x-internal-service-key': getInternalKey() } });

      const results = dispRes.data?.results || [];
      for (const r of results) {
        if (r.provider_id) {
          // Same locked write-back production uses (provider advisory lock).
          const { applyDispatchWriteBack } = await import('../services/bookingDispatchService');
          await applyDispatchWriteBack({ bookingRef: String(r.booking_id), providerUserId: String(r.provider_id) });
        }
      }
      res.json({ dispatch_results: results, address_used: address });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });
}

router.get('/my', protect, getMyBookings);
// Public policy facts for the refund-policy / cancellations pages. Literal
// segment registered before the /:id catch-all, like /my above.
router.get('/cancellation-policy', getCancellationPolicy);
router.get('/user', protect, getMyBookings);
router.get('/user/bookings', protect, getMyBookings);
router.post('/batch', internalAuth, getBookingsBatch);
// Another customer's booking history is a sensitive read: it carries the
// address, the service and the money. It now requires `bookings:view`
// (operations_admin, support_admin, super_admin) instead of a bare `admin`
// guard that let finance_admin read any customer's bookings directly.
router.get('/user/:userId', protect, admin, checkPermission('bookings', 'view'), getBookingsByUserId);
router.get('/provider/:providerId/stats', internalAuth, getProviderBookingStats);
router.post('/provider-stats-batch', internalAuth, getProviderBookingStatsBatch);
router.get('/provider/:providerId', protect, getBookingsByProvider);

import { checkCouponUsageInternal, applyCouponInternal, releaseCouponInternal } from '../controllers/booking/couponRedemptionController';

// Internal route — only callable by services with x-internal-service-key
router.put('/internal/:id/assign', internalAuth, assignProviderInternal);
router.put('/internal/:id/unassign', internalAuth, unassignProviderInternal);
router.get('/internal/completed-unsettled', internalAuth, getCompletedUnsettledBookings);
router.get('/internal/active-count', internalAuth, getCustomerActiveBookingCount);
router.get('/internal/provider-active-count', internalAuth, getProviderActiveBookingCount);
router.get('/internal/active-booking/:providerId', internalAuth, getActiveBookingByProvider);
router.get('/internal/:id', internalAuth, getBookingById);
router.post('/internal/update-payment-status', internalAuth, updatePaymentStatusInternal);
router.post('/internal/coupons/usage-check', internalAuth, checkCouponUsageInternal);
router.post('/internal/coupons/apply', internalAuth, applyCouponInternal);
router.post('/internal/coupons/release', internalAuth, releaseCouponInternal);
// Internal: a trusted service submits a server-verified face capture; the
// verdict and provider binding are derived here, never asserted by the caller.
router.post('/internal/face-verifications', internalAuth, recordFaceVerification);

// Partner release requests — the list route is a single literal segment, so it
// must be registered before the /:id catch-all below.
router.get('/release-requests', protect, admin, checkPermission('bookings', 'view'), listReleaseRequests);
router.post('/release-requests/:requestId/resolve', protect, admin, checkPermission('bookings', 'assign'), resolveReleaseRequest);

// Admin slot reservations (Calendar step of the scheduled-booking saga).
// Registered before the /:id catch-all below.
router.get('/admin/slot-holds', protect, admin, checkPermission('bookings', 'view'), listSlotHolds);
router.post('/admin/slot-holds/:id/release', protect, admin, checkPermission('bookings', 'assign'), releaseSlotHold);
router.post('/admin/slot-holds/:id/finalize', protect, admin, checkPermission('bookings', 'update'), finalizeSlotHold);

// Booking-centric payment/settlement report (read-only). Literal segment, so it
// is registered before the /:id catch-all below.
router.get('/admin/payment-overview', protect, admin, checkPermission('payments', 'view'), getAdminBookingPayments);

// Recurring plans. These literal segments must be registered before the /:id
// catch-all below; within the group, the fixed paths (/validate, /my) precede
// /:id so they are never swallowed by the id param.
router.post('/recurring-plans/validate', protect, validateRecurringPlan);
router.get('/recurring-plans/my', protect, getMyRecurringPlans);
router.get('/recurring-plans', protect, admin, checkPermission('bookings', 'view'), listRecurringPlans);
router.post('/recurring-plans', protect, validate(recurringPlanSchema), createRecurringPlan);
router.get('/recurring-plans/:id/runs', protect, getRecurringPlanRuns);
router.get('/recurring-plans/:id', protect, getRecurringPlan);
router.post('/recurring-plans/:id/pause', protect, pauseRecurringPlan);
router.post('/recurring-plans/:id/resume', protect, resumeRecurringPlan);
router.post('/recurring-plans/:id/cancel', protect, cancelRecurringPlan);
// AWAITING_PRICE_APPROVAL lifecycle: only the owning customer (or an admin) may
// accept or decline a held occurrence. Provider is never allowed here (silent
// price increases are forbidden by the design).
router.post('/recurring-plans/:id/runs/:runId/confirm-price', protect, confirmRecurringRunPrice);
router.post('/recurring-plans/:id/runs/:runId/decline-price', protect, declineRecurringRunPrice);

router.get('/:id', protect, getBookingById);
// Itemised customer bill, read from the immutable financial snapshot.
router.get('/:id/bill', protect, getBookingBill);
router.get('/:id/activity', protect, admin, checkPermission('bookings', 'view'), getBookingActivity);

// Admin direct assignment (forced; reason/override enforced in controller)
router.get('/:id/assign-candidates', protect, admin, checkPermission('bookings', 'view'), bookingAssignCandidates);
router.post('/:id/admin-assign', protect, admin, checkPermission('bookings', 'assign'), adminAssignProvider);
router.post('/:id/admin-reassign', protect, admin, checkPermission('bookings', 'assign'), adminReassignProvider);
// Admin-authored order description shown to the customer in the mobile app
router.put('/:id/order-description', protect, admin, checkPermission('bookings', 'update'), updateOrderDescription);
router.put('/:id/status', protect, updateBookingStatus);
router.put('/:id/cancel', protect, handleCustomerCancellation);
// Admin direct reschedule (naive, no fee/amendment state machine). Restricted
// to admin; customers go through the /reschedule/* amendment flow below.
// `bookings:update` is operations_admin + super_admin: a read-only role
// (support_admin holds bookings:view) may look at a booking but may not move
// its slot.
router.put('/:id/reschedule', protect, admin, checkPermission('bookings', 'update'), rescheduleBooking);
router.post('/:id/release-request', protect, createReleaseRequest);
router.post('/:id/arrival-check', protect, validateProviderArrival);
// RETIRED (audit C8/D3): answers 410. Kept mounted so stale clients get an
// actionable error instead of a 404. The start gate lives on verify-start-otp.
router.post('/:id/verify', protect, verifyBookingOtp);
router.post('/:id/start-service', protect, startService);
router.post('/:id/verify-start-otp', protect, bookingOtpLimiter, verifyStartOtp);
router.post('/:id/finish-service', protect, finishService);
router.post('/:id/verify-end-otp', protect, bookingOtpLimiter, verifyEndOtp);
router.post('/:id/resend-otp', protect, bookingOtpLimiter, resendOtp);

// Extend a Job / Request Additional Work (live-booking amendment state
// machine). These hang under the /:id group next to the OTP/verify routes.
router.post('/:id/extend/request', protect, amendmentLimiter, validate(extendRequestSchema), requestExtend);
router.post('/:id/extend/quote', protect, quoteExtend);
router.post('/:id/extend/reject', protect, rejectExtend);
router.post('/:id/extend/approve', protect, approveExtend);
router.post('/:id/extend/decline', protect, declineExtend);
router.post('/:id/additional-work/request', protect, amendmentLimiter, validate(additionalWorkRequestSchema), requestAdditionalWork);
router.post('/:id/additional-work/quote', protect, quoteAdditionalWork);
router.post('/:id/additional-work/reject', protect, rejectAdditionalWork);
router.post('/:id/additional-work/approve', protect, approveAdditionalWork);
router.post('/:id/additional-work/decline', protect, declineAdditionalWork);
// Scope Change (Gate 4A repricing engine): provider proposes -> server quotes ->
// customer approves -> server applies, with delta gating (increase waits for
// verified payment capture; decrease creates a refund obligation).
router.post('/:id/scope-change/request', protect, amendmentLimiter, requestScopeChange);
router.post('/:id/scope-change/quote', protect, quoteScopeChange);
router.post('/:id/scope-change/reject', protect, rejectScopeChange);
router.post('/:id/scope-change/approve', protect, approveScopeChange);
router.post('/:id/scope-change/decline', protect, declineScopeChange);
// Customer reschedule (apply-then-collect amendment): request a fee quote ->
// approve (apply the slot transactionally, then collect the fee) -> decline.
router.post('/:id/reschedule/request', protect, amendmentLimiter, requestReschedule);
router.post('/:id/reschedule/approve', protect, approveReschedule);
router.post('/:id/reschedule/decline', protect, declineReschedule);
router.get('/:id/amendments/pending', protect, getPendingAmendments);
router.get('/:id/amendments/:amendmentId/payment', protect, getAmendmentPaymentStatus);
router.get('/:id/amendments', protect, getAmendmentHistory);

// Payment collection routes
import { collectCash, requestUpi, regeneratePaymentLink, confirmCashPayment, disputePayment, adminPaymentOverride, adminResendLink, adminCancelLink, adminMarkOffline, adminForceSettlement, adminRetrySettlement, adminRetryPayout, internalUpiConfirmed, internalApplyPaymentCollection, getPaymentCollectionStatus, getPaymentCollectionAudit } from '../controllers/booking/paymentCollectionController';

router.post('/:id/collect-cash', protect, collectCash);
router.post('/:id/payment/collect-cash', protect, collectCash);
router.post('/:id/request-upi', protect, requestUpi);
router.post('/:id/regenerate-payment-link', protect, regeneratePaymentLink);
router.post('/:id/confirm-cash-payment', protect, confirmCashPayment);
router.post('/:id/dispute-payment', protect, disputePayment);
router.post('/:id/admin-payment-override', protect, admin, checkPermission('payments', 'update'), adminPaymentOverride);
router.post('/:id/admin-resend-link', protect, admin, checkPermission('payments', 'update'), adminResendLink);
router.post('/:id/admin-cancel-link', protect, admin, checkPermission('payments', 'update'), adminCancelLink);
router.post('/:id/admin-mark-offline', protect, admin, checkPermission('payments', 'update'), adminMarkOffline);
router.post('/:id/admin-force-settlement', protect, admin, checkPermission('payouts', 'update'), adminForceSettlement);
router.post('/:id/admin-retry-settlement', protect, admin, checkPermission('payouts', 'update'), adminRetrySettlement);
router.post('/:id/admin-retry-payout', protect, admin, checkPermission('payouts', 'update'), adminRetryPayout);
router.get('/:id/payment-collection', protect, getPaymentCollectionStatus);
router.get('/:id/payment-collection-audit', protect, admin, checkPermission('payments', 'view'), getPaymentCollectionAudit);

// Internal: called by payment-service webhook
router.post('/internal/payment-collection/upi-confirmed', internalAuth, internalUpiConfirmed);
// Internal: called by payment-service outbox dispatcher — canonical partner
// collection (cash / partner UPI) overwrites this booking-side projection.
router.post('/internal/payment-collection/apply', internalAuth, internalApplyPaymentCollection);
// Internal: called by the payment-service webhook to confirm an amendment
// price-delta collection (extend). Idempotent via the unique webhook key.
router.post('/internal/amendment-payment/confirmed', internalAuth, internalAmendmentPaymentConfirmed);

// Internal: called by refund-service outbox poller (Defect J fix)
router.post('/internal/refund-sync', internalAuth, async (req, res) => {
  try {
    const refund_event_id = req.body.refund_event_id || req.body.refundEventId || req.body.refundId;
    const booking_id = req.body.booking_id || req.body.bookingId;
    const refund_amount = req.body.refund_amount || req.body.refundAmount;
    const refund_type = req.body.refund_type || req.body.refundType || 'full';

    if (!refund_event_id || !booking_id) {
      res.status(400).json({ success: false, message: 'refund_event_id and booking_id required' });
      return;
    }

    const db = getDb();
    const paymentStatus = refund_type === 'full' ? 'refunded' : 'partially_refunded';

    // Idempotent: only update if not already in target state
    const result = await db.query(
      `UPDATE booking.bookings
       SET payment_status = $1, finance_status = 'pending',
           version = version + 1, updated_at = NOW()
       WHERE (id = public.try_uuid($2) OR booking_id = $2)
         AND payment_status IS DISTINCT FROM $1
       RETURNING id`,
      [paymentStatus, String(booking_id)]
    );

    res.json({
      success: true,
      updated: (result.rowCount || 0) > 0,
      idempotent: (result.rowCount || 0) === 0
    });
  } catch (err: any) {
    console.error('[REFUND-SYNC] Booking update failed:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
});

export default router;

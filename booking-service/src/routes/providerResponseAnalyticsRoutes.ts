import { Router } from 'express';
import { protect, admin, checkPermission } from '../middleware/authMiddleware';
import {
  getAnalyticsStats,
  getAnalyticsList,
  getBookingResponseDetails,
  getProviderResponseMetrics,
  warnProvider,
  suspendProvider,
  exportAnalyticsReport
} from '../controllers/admin/providerResponseAnalyticsController';

const router = Router();

router.use(protect, admin);

// The admin sidebar shows "Provider Analytics" to every role that holds
// `providers:view`, so the read surface is gated on exactly that cell. The two
// operational actions (warn / suspend a provider) are writes and need
// `providers:update` — a support_admin may look, but not act.
router.get('/stats', checkPermission('providers', 'view'), getAnalyticsStats);
router.get('/', checkPermission('providers', 'view'), getAnalyticsList);
router.get('/providers/:providerId', checkPermission('providers', 'view'), getProviderResponseMetrics);
router.get('/:bookingId', checkPermission('providers', 'view'), getBookingResponseDetails);
router.post('/export', checkPermission('providers', 'view'), exportAnalyticsReport);
router.post('/provider/:id/warn', checkPermission('providers', 'update'), warnProvider);
router.post('/provider/:id/suspend', checkPermission('providers', 'update'), suspendProvider);

export default router;

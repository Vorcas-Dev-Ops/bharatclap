import express from 'express';
import { protect, admin, checkPermission } from '../middleware/authMiddleware';
import {
  getFinanceRevenueComponents,
  getFinanceByCategory,
  getFinanceTransactions,
} from '../controllers/booking/financeAnalyticsController';

/**
 * Admin Finance & Revenue read-only analytics (booking-service owns the
 * booking financial snapshots). Each endpoint enforces its OWN granular
 * `finance:*` permission — never a broad finance-view catch-all — and the
 * permission is re-derived from the admin's LIVE record by `protect` +
 * `checkPermission`, never trusted from a client header (Correction C).
 *
 * These paths are mounted at /api/bookings/admin/finance BEFORE the general
 * /api/bookings router so the /:id catch-all can never swallow them.
 */
const router = express.Router();

router.get(
  '/revenue-components',
  protect,
  admin,
  checkPermission('finance', 'revenue_view'),
  getFinanceRevenueComponents
);

router.get(
  '/by-category',
  protect,
  admin,
  checkPermission('finance', 'revenue_view'),
  getFinanceByCategory
);

router.get(
  '/transactions',
  protect,
  admin,
  checkPermission('finance', 'transactions_view'),
  getFinanceTransactions
);

export default router;

import express from 'express';
import { protect, admin, checkPermission } from '../middleware/authMiddleware';
import { internalAuth } from '../middleware/internalAuth';
import {
  createCoupon,
  getAllCoupons,
  getAllCouponsAdmin,
  updateCoupon,
  deleteCoupon,
  getCouponStats,
  getCouponAnalytics,
  getCouponUsage,
  validateCoupon,
  consumeCouponInternal
} from '../controllers/couponController';

const router = express.Router();

// The public LIST is the customer coupon sheet: it returns the coupon code
// and the discount, and deliberately NOT the marketing budget / redemption
// counters (see `toPublicCoupon`). The admin LIST keeps the full row and is
// gated on the same `catalog:view` cell as the other admin reads, so the
// admin UI and the API agree on who may see the budget.
//
// `/admin` is registered before the `/:id/...` reads so the path is never
// interpreted as a coupon identifier.
router.get('/', getAllCoupons);
router.get('/admin', protect, admin, checkPermission('catalog', 'view'), getAllCouponsAdmin);
router.post('/validate', validateCoupon);
router.post('/internal/consume', internalAuth, consumeCouponInternal);

router.post('/', protect, admin, checkPermission('catalog', 'update'), createCoupon);
router.get('/stats', protect, admin, checkPermission('catalog', 'view'), getCouponStats);
router.put('/:id', protect, admin, checkPermission('catalog', 'update'), updateCoupon);
router.delete('/:id', protect, admin, checkPermission('catalog', 'update'), deleteCoupon);
router.get('/:id/analytics', protect, admin, checkPermission('catalog', 'view'), getCouponAnalytics);
router.get('/:id/usage', protect, admin, checkPermission('catalog', 'view'), getCouponUsage);

export default router;

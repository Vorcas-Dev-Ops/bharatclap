import express from 'express';
import {
  getCouponUsages,
  getCouponUsageStats,
  getCouponDailyUsage,
  deleteCouponUsages
} from '../controllers/couponUsageController';
import { internalAuth } from '@bharatclap/shared';

const router = express.Router();

// The redemption ledger is owned by payment-service and read/written by
// catalog-service (which owns the coupon UI). It used to be mounted with NO
// guard at all, and payment-service's port is published by docker-compose, so
// anyone who could reach it could read every redemption or DELETE a coupon's
// usage rows — which erases the redemption history a coupon's usage limit is
// enforced against.
//
// The callers (catalog-service) authenticate with `x-internal-service-key`,
// the same credential the other internal endpoints in the platform use.
router.get('/stats',   internalAuth, getCouponUsageStats);
router.get('/daily',   internalAuth, getCouponDailyUsage);
router.get('/',        internalAuth, getCouponUsages);
router.delete('/',     internalAuth, deleteCouponUsages);

export default router;
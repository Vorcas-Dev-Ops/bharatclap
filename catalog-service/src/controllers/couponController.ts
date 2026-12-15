import { Request, Response } from 'express';
import { CouponRepository } from '../repositories/couponRepository';
import axios from 'axios';
import { getUsersBatch, getBookingsBatch } from '../utils/internalApi';
import { getInternalServiceKey } from '@bharatclap/shared';
import { getCache, setCache, deleteCache } from '../config/redis';

const PAYMENT_URL = process.env.PAYMENT_SERVICE_URL || 'http://127.0.0.1:5005';

// payment-service owns the coupon redemption ledger and serves it on
// internal-only routes (they require `x-internal-service-key`).
const paymentInternalHeaders = () => ({ 'x-internal-service-key': getInternalServiceKey() });

// @desc    Create coupon
// @route   POST /api/coupons
// @access  Private/Admin
export const createCoupon = async (req: Request, res: Response): Promise<void> => {
  try {
    const coupon = await CouponRepository.create(req.body);

    // Invalidate coupons cache
    await deleteCache('catalog:coupons:*');

    // Trigger Coupon/Offer Broadcast Notification
    try {
      const NOTIFICATION_SERVICE_URL = process.env.NOTIFICATION_SERVICE_URL || 'http://127.0.0.1:5006';
      const internalKey = getInternalServiceKey();
      const importAxios = (await import('axios')).default;

      const discText = coupon.discountType === 'flat' ? `₹${coupon.discountValue}` : `${coupon.discountValue}%`;

      importAxios.post(`${NOTIFICATION_SERVICE_URL}/api/notifications`, {
        recipient_type: 'User',
        title: 'New Offer Available!',
        message: `Use code ${coupon.code} to get ${discText} off: ${coupon.description}`,
        type: 'system_alert',
        metadata: { coupon_code: coupon.code, discount_value: coupon.discountValue }
      }, {
        headers: { 'x-internal-service-key': internalKey }
      }).catch((err: any) => console.error('[NOTIFICATION] Failed to broadcast new offer:', err.message));

      importAxios.post(`${NOTIFICATION_SERVICE_URL}/api/notifications`, {
        recipient_type: 'Provider',
        title: 'New Promotional Campaign!',
        message: `Special campaign ${coupon.code} launched: ${coupon.description}`,
        type: 'system_alert',
        metadata: { coupon_code: coupon.code, discount_value: coupon.discountValue }
      }, {
        headers: { 'x-internal-service-key': internalKey }
      }).catch((err: any) => console.error('[NOTIFICATION] Failed to broadcast provider promo:', err.message));
    } catch (notifErr: any) {
      console.error('[NOTIFICATION] Failed to send new offer broadcast:', notifErr.message);
    }

    res.status(201).json({ message: 'Coupon created successfully', coupon });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

/**
 * The columns a CUSTOMER may see on the public coupon list.
 *
 * A coupon CODE is meant to be public — the Flutter coupon sheet reads
 * GET /api/coupons to show the available offers, and POST
 * /api/coupons/validate is what actually decides the discount. The MARKETING
 * BUDGET is not: the total budget, the amount already spent and the
 * redemption counters tell an attacker how much discount is still left to
 * harvest. Those columns are therefore dropped from the public projection and
 * kept for the admin view only.
 */
const PUBLIC_COUPON_FIELDS = [
  'id', '_id', 'name', 'code', 'description',
  'discount_type', 'discountType', 'discount_value', 'discountValue', 'currency',
  'min_order_amount', 'minOrderAmount', 'max_discount_limit', 'maxDiscountLimit',
  'auto_apply', 'autoApply', 'is_featured', 'isFeatured',
  'badge_label', 'badgeLabel', 'highlight_gradient', 'highlightGradient',
  'start_date', 'startDate', 'expiry_date', 'expiryDate', 'status',
  'is_first_order_only', 'isFirstOrderOnly',
  'target_audience', 'targetAudience',
  'allowed_services', 'allowedServices',
  'allowed_categories', 'allowedCategories',
  'allowed_memberships', 'allowedMemberships',
] as const;

/** Strip the marketing internals from a coupon row. */
const toPublicCoupon = (coupon: any): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const field of PUBLIC_COUPON_FIELDS) out[field] = coupon?.[field];
  return out;
};

// @desc    Get all coupons (public projection)
// @route   GET /api/coupons
// @access  Public
export const getAllCoupons = async (req: Request, res: Response): Promise<void> => {
  try {
    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 20;

    // The key names the PROJECTION, not just the page: a cache entry written
    // before the projection existed holds the full row and must not be served
    // to the public list. Both keys are still invalidated by the
    // `catalog:coupons:*` wildcard on every write.
    const cacheKey = `catalog:coupons:public:page:${page}:limit:${limit}`;
    const cachedData = await getCache(cacheKey);

    if (cachedData) {
      res.status(200).json(JSON.parse(cachedData));
      return;
    }

    const coupons = await CouponRepository.findWithPaging(page, limit);
    const publicCoupons = coupons.map(toPublicCoupon);

    await setCache(cacheKey, publicCoupons, 3600); // 1 hour TTL
    res.status(200).json(publicCoupons);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get all coupons (admin view, including the marketing budget)
// @route   GET /api/coupons/admin
// @access  Private/Admin
export const getAllCouponsAdmin = async (req: Request, res: Response): Promise<void> => {
  try {
    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 20;

    const cacheKey = `catalog:coupons:admin:page:${page}:limit:${limit}`;
    const cachedData = await getCache(cacheKey);

    if (cachedData) {
      res.status(200).json(JSON.parse(cachedData));
      return;
    }

    const coupons = await CouponRepository.findWithPaging(page, limit);

    await setCache(cacheKey, coupons, 3600); // 1 hour TTL
    res.status(200).json(coupons);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Update coupon
// @route   PUT /api/coupons/:id
// @access  Private/Admin
export const updateCoupon = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const coupon = await CouponRepository.update(id, req.body);
    if (!coupon) {
      res.status(404).json({ message: 'Coupon not found' });
      return;
    }

    // Invalidate coupons cache
    await deleteCache('catalog:coupons:*');

    res.status(200).json({ message: 'Coupon updated successfully', coupon });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Delete coupon
// @route   DELETE /api/coupons/:id
// @access  Private/Admin
export const deleteCoupon = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const success = await CouponRepository.softDelete(id);
    if (!success) {
      res.status(404).json({ message: 'Coupon not found' });
      return;
    }

    // Delegate coupon-usage cleanup to payment-service (data owner)
    await axios.delete(`${PAYMENT_URL}/api/coupon-usages?couponId=${id}`, { headers: paymentInternalHeaders() }).catch(() => {});

    // Invalidate coupons cache
    await deleteCache('catalog:coupons:*');

    res.status(200).json({ message: 'Coupon deleted successfully' });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get coupon statistics
// @route   GET /api/coupons/stats
// @access  Private/Admin
export const getCouponStats = async (req: Request, res: Response): Promise<void> => {
  try {
    const totalCoupons = await CouponRepository.count();
    const activeOffers = await CouponRepository.count('active');

    // Delegate usage stats to payment-service (data owner)
    const statsRes = await axios.get(`${PAYMENT_URL}/api/coupon-usages/stats`, { headers: paymentInternalHeaders() }).catch(() => ({ data: { totalRedemptions: 0, totalDiscountGiven: 0 } }));
    const { totalRedemptions, totalDiscountGiven } = statsRes.data;

    res.status(200).json({ totalCoupons, activeOffers, totalRedemptions, totalDiscountGiven });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get coupon analytics
// @route   GET /api/coupons/:id/analytics
// @access  Private/Admin
export const getCouponAnalytics = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;

    // Fetch raw usages from payment-service
    const usageRes = await axios.get(`${PAYMENT_URL}/api/coupon-usages?couponId=${id}`, { headers: paymentInternalHeaders() }).catch(() => ({ data: [] }));
    const rawRedemptions: any[] = usageRes.data;

    const userIds = rawRedemptions.map((r: any) => r.userId).filter(Boolean).map(String);
    const bookingIds = rawRedemptions.map((r: any) => r.bookingId).filter(Boolean).map(String);

    const users = await getUsersBatch(userIds).catch(() => []);
    const userMap = new Map(users.map((u: any) => [String(u._id || u.id), u]));

    const bookings = await getBookingsBatch(bookingIds).catch(() => []);
    const bookingMap = new Map(bookings.map((b: any) => [String(b._id || b.id), b]));

    const redemptions = rawRedemptions.map((r: any) => ({
      ...r,
      userId:    userMap.get(String(r.userId))    || r.userId,
      bookingId: bookingMap.get(String(r.bookingId)) || r.bookingId
    }));

    const totalRedemptions  = redemptions.length;
    const totalDiscount     = redemptions.reduce((sum: number, r: any) => sum + (r.discountApplied || 0), 0);
    const revenueGenerated  = redemptions.reduce((sum: number, r: any) => sum + (r.bookingId?.total_amount || 0), 0);

    // Fetch daily chart from payment-service
    const dailyRes = await axios.get(`${PAYMENT_URL}/api/coupon-usages/daily?couponId=${id}`, { headers: paymentInternalHeaders() }).catch(() => ({ data: [] }));
    const dailyUsage = dailyRes.data;

    res.status(200).json({
      summary: {
        totalRedemptions,
        totalDiscount,
        revenueGenerated,
        conversionRate: totalRedemptions > 0 ? (totalRedemptions / 100).toFixed(2) : 0
      },
      dailyUsage,
      redemptions
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get coupon usage
// @route   GET /api/coupons/:id/usage
// @access  Private/Admin
export const getCouponUsage = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;

    // Fetch raw usages from payment-service
    const usageRes = await axios.get(`${PAYMENT_URL}/api/coupon-usages?couponId=${id}`, { headers: paymentInternalHeaders() }).catch(() => ({ data: [] }));
    const rawUsage: any[] = usageRes.data;

    const userIds    = rawUsage.map((r: any) => r.userId).filter(Boolean).map(String);
    const bookingIds = rawUsage.map((r: any) => r.bookingId).filter(Boolean).map(String);

    const users = await getUsersBatch(userIds).catch(() => []);
    const userMap = new Map(users.map((u: any) => [String(u._id || u.id), u]));

    const bookings = await getBookingsBatch(bookingIds).catch(() => []);
    const bookingMap = new Map(bookings.map((b: any) => [String(b._id || b.id), b]));

    const usage = rawUsage.map((r: any) => ({
      ...r,
      userId:    userMap.get(String(r.userId))    || r.userId,
      bookingId: bookingMap.get(String(r.bookingId)) || r.bookingId
    }));

    res.status(200).json(usage);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Validate coupon
// @route   POST /api/coupons/validate
// @access  Public/Private
export const validateCoupon = async (req: Request, res: Response): Promise<void> => {
  try {
    const { code, userId, cartAmount } = req.body;
    if (!code || !userId || !cartAmount) {
      res.status(400).json({ message: 'code, userId, and cartAmount are required' });
      return;
    }

    const coupon = await CouponRepository.findByCode(code);
    if (!coupon) {
      res.status(404).json({ message: 'Coupon not found' });
      return;
    }

    if (coupon.status !== 'active') {
      res.status(400).json({ message: 'Coupon is inactive or expired' });
      return;
    }

    const now = new Date();
    if (now < new Date(coupon.startDate) || now > new Date(coupon.expiryDate)) {
      res.status(400).json({ message: 'Coupon is out of validity date range' });
      return;
    }

    if (cartAmount < coupon.minOrderAmount) {
      res.status(400).json({ message: `Minimum order value of ₹${coupon.minOrderAmount} required` });
      return;
    }

    // Budget Protection Check
    const discount = coupon.discountType === 'percentage' 
      ? Math.min((cartAmount * coupon.discountValue) / 100, coupon.maxDiscountLimit || Infinity)
      : coupon.discountValue;

    if ((coupon.currentBudgetSpent || 0) + discount > coupon.totalBudget) {
      res.status(400).json({ message: 'Coupon campaign budget limit reached' });
      return;
    }

    if ((coupon.currentGlobalUsage || 0) >= coupon.usageLimit) {
      res.status(400).json({ message: 'Coupon usage limit reached' });
      return;
    }

    // Usage Cap Check & First-Order check (by calling booking-service internal API)
    const BOOKING_URL = process.env.BOOKING_SERVICE_URL || 'http://127.0.0.1:5004';
    try {
      const response = await axios.post(`${BOOKING_URL}/api/bookings/internal/coupons/usage-check`, {
        couponId: coupon.id,
        userId,
        perUserLimit: coupon.perUserLimit,
        isFirstOrderOnly: coupon.isFirstOrderOnly
      }, {
        headers: { 'x-internal-service-key': process.env.INTERNAL_SERVICE_KEY || '' }
      });

      if (!response.data.allowed) {
        res.status(400).json({ message: response.data.message || 'Coupon usage limit exceeded for this user' });
        return;
      }
    } catch (err: any) {
      console.error('[COUPON VALIDATION] Failed to check usage with booking-service:', err.message);
      res.status(500).json({ message: 'Failed to verify coupon usage limits' });
      return;
    }

    res.status(200).json({
      isValid: true,
      couponId: coupon.id,
      code: coupon.code,
      discountType: coupon.discountType,
      discountValue: coupon.discountValue,
      discountApplied: discount
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Internal endpoint to increment coupon counters upon completed booking
// @route   POST /api/coupons/internal/consume
// @access  Public (Internal Auth)
export const consumeCouponInternal = async (req: Request, res: Response): Promise<void> => {
  try {
    const { couponId, discountApplied } = req.body;
    if (!couponId) {
      res.status(400).json({ message: 'couponId is required' });
      return;
    }

    const discountNum = Number(discountApplied || 0);
    const coupon = await CouponRepository.incrementUsage(couponId, discountNum);

    if (!coupon) {
      res.status(404).json({ message: 'Coupon not found' });
      return;
    }

    res.json({ message: 'Coupon stats updated successfully (atomic)', coupon });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

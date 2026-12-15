import express from 'express';
import {
  getBanners,
  getAllBannersAdmin,
  createBanner,
  updateBanner,
  deleteBanner,
  getMyProviderBanners,
  reorderBanners,
} from '../controllers/bannerController';
import { protect, admin, checkPermission } from '../middleware/authMiddleware';

const router = express.Router();

router.route('/')
  .get(getBanners)
  .post(protect, admin, checkPermission('catalog', 'update'), createBanner);

router.get('/admin', protect, admin, checkPermission('catalog', 'view'), getAllBannersAdmin);
router.put('/reorder', protect, admin, checkPermission('catalog', 'update'), reorderBanners);
router.get('/provider/me', protect, getMyProviderBanners);

router.route('/:id')
  .put(protect, admin, checkPermission('catalog', 'update'), updateBanner)
  .delete(protect, admin, checkPermission('catalog', 'update'), deleteBanner);

export default router;

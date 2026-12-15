import express from 'express';
import { getActiveOffers, getAllOffersAdmin, createOffer, updateOffer, deleteOffer } from '../controllers/offerController';
import { protect, admin, checkPermission } from '../middleware/authMiddleware';

const router = express.Router();

router.route('/')
  .get(getActiveOffers)
  .post(protect, admin, checkPermission('catalog', 'update'), createOffer);

router.get('/admin', protect, admin, checkPermission('catalog', 'view'), getAllOffersAdmin);

router.route('/:id')
  .put(protect, admin, checkPermission('catalog', 'update'), updateOffer)
  .delete(protect, admin, checkPermission('catalog', 'update'), deleteOffer);

export default router;

import express from 'express';
import {
  getSubServices,
  getSubServiceById,
  createSubService,
  updateSubService,
  deleteSubService,
} from '../controllers/subServiceController';
import {
  getPricing,
  updatePricing,
  listOptionGroups,
  createOptionGroup,
  updateOptionGroup,
  deleteOptionGroup,
  listAddons,
  addAddon,
  updateAddon,
  removeAddon,
} from '../controllers/subServicePricingController';
import { protect, admin } from '../middleware/authMiddleware';

const router = express.Router();

router.get('/',     getSubServices);
router.get('/:id',  getSubServiceById);
router.post('/',    protect, admin, createSubService);
router.put('/:id',  protect, admin, updateSubService);
router.delete('/:id', protect, admin, deleteSubService);

// 064 pricing-model children (migration 064). Separate plural segments so
// they never collide with the /:id routes above. Admin-only.
router.get('/:id/pricing',            protect, admin, getPricing);
router.put('/:id/pricing',            protect, admin, updatePricing);
router.get('/:id/option-groups',      protect, admin, listOptionGroups);
router.post('/:id/option-groups',     protect, admin, createOptionGroup);
router.put('/:id/option-groups/:groupId',         protect, admin, updateOptionGroup);
router.delete('/:id/option-groups/:groupId',      protect, admin, deleteOptionGroup);
router.get('/:id/addons',             protect, admin, listAddons);
router.post('/:id/addons',            protect, admin, addAddon);
router.put('/:id/addons/:accessoryId',            protect, admin, updateAddon);
router.delete('/:id/addons/:accessoryId',         protect, admin, removeAddon);

export default router;

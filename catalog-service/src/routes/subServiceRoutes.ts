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
import { protect, admin, checkPermission } from '../middleware/authMiddleware';

const router = express.Router();

router.get('/',     getSubServices);
router.get('/admin', protect, admin, checkPermission('catalog', 'view'), (req, res) => {
  res.locals.catalogAdminView = true;
  return getSubServices(req, res);
});
router.get('/:id',  getSubServiceById);
router.post('/',    protect, admin, checkPermission('catalog', 'update'), createSubService);
router.put('/:id',  protect, admin, checkPermission('catalog', 'update'), updateSubService);
router.delete('/:id', protect, admin, checkPermission('catalog', 'update'), deleteSubService);

// 064 pricing-model children (migration 064). Separate plural segments so
// they never collide with the /:id routes above. Admin-only.
router.get('/:id/pricing',            protect, admin, checkPermission('catalog', 'view'), getPricing);
router.put('/:id/pricing',            protect, admin, checkPermission('catalog', 'update'), updatePricing);
router.get('/:id/option-groups',      protect, admin, checkPermission('catalog', 'view'), listOptionGroups);
router.post('/:id/option-groups',     protect, admin, checkPermission('catalog', 'update'), createOptionGroup);
router.put('/:id/option-groups/:groupId',         protect, admin, checkPermission('catalog', 'update'), updateOptionGroup);
router.delete('/:id/option-groups/:groupId',      protect, admin, checkPermission('catalog', 'update'), deleteOptionGroup);
router.get('/:id/addons',             protect, admin, checkPermission('catalog', 'view'), listAddons);
router.post('/:id/addons',            protect, admin, checkPermission('catalog', 'update'), addAddon);
router.put('/:id/addons/:accessoryId',            protect, admin, checkPermission('catalog', 'update'), updateAddon);
router.delete('/:id/addons/:accessoryId',         protect, admin, checkPermission('catalog', 'update'), removeAddon);

export default router;

import express from 'express';
import { 
  addProviderService, 
  getProviderServices, 
  updateProviderService, 
  deleteProviderService, 
  getAllProviderServices,
  updateServiceLocationStatus,
  requestLocationChange,
  getMyLocationChangeRequest,
  getAdminLocationChangeRequests,
  reviewLocationChangeRequest
} from '../controllers/providerServiceController';
import { protect, admin, providerOnly, checkPermission } from '../middleware/authMiddleware';

const router = express.Router();

router.put('/locations/manage', protect, providerOnly, updateServiceLocationStatus);
router.post('/locations/request-change', protect, providerOnly, requestLocationChange);
router.get('/locations/my-change-request', protect, providerOnly, getMyLocationChangeRequest);
// The admin change-request queue is provider governance: reading it is
// `providers:view` and reviewing (approving / rejecting a service-area
// change) is `providers:update`. Both previously carried a bare `admin`
// guard, so any admin sub-role — finance_admin included — could approve a
// provider's service-area change.
router.get('/admin/change-requests', protect, admin, checkPermission('providers', 'view'), getAdminLocationChangeRequests);
router.put('/admin/change-requests/:id/review', protect, admin, checkPermission('providers', 'update'), reviewLocationChangeRequest);

router.route('/')
  .get(protect, admin, getAllProviderServices)
  .post(protect, providerOnly, addProviderService);

router.get('/:providerId', getProviderServices);

router.route('/:id')
  .put(protect, providerOnly, updateProviderService)
  .delete(protect, providerOnly, deleteProviderService);

export default router;

import express from 'express';
import {
  getServices,
  getServiceById,
  getBookingOverviewBundle,
  getCatalogCacheMetrics,
  getCatalogPrometheusMetrics,
  createService,
  updateService,
  deleteService,
} from '../controllers/serviceController';
import {
  getRelatedServices,
  getServiceRelations,
  setServiceRelations,
  updateServiceRelation,
  deleteServiceRelation,
} from '../controllers/serviceRelationController';
import {
  getServiceContent,
  getServiceContentAdmin,
  setServiceContent,
} from '../controllers/serviceContentController';
import { protect, admin } from '../middleware/authMiddleware';

const router = express.Router();

router.get('/',                     getServices);
router.get('/cache-metrics',        protect, admin, getCatalogCacheMetrics);
router.get('/metrics/prometheus',   getCatalogPrometheusMetrics);
router.get('/booking-overview/:id', getBookingOverviewBundle);

// 076 related-services mapping. Registered before the generic '/:id' route so
// the two-segment paths are never interpreted as a service identifier.
router.get('/:serviceId/related',   getRelatedServices);
router.get('/:serviceId/relations', protect, admin, getServiceRelations);
router.put('/:serviceId/relations', protect, admin, setServiceRelations);
router.patch('/:serviceId/relations/:relationId',  protect, admin, updateServiceRelation);
router.delete('/:serviceId/relations/:relationId', protect, admin, deleteServiceRelation);

// 078 detail content (how-it-works / aftercare / FAQ). Public read is cached;
// the admin pair sits under '/content/admin' so no middleware ever runs on the
// customer path.
router.get('/:serviceId/content',       getServiceContent);
router.get('/:serviceId/content/admin', protect, admin, getServiceContentAdmin);
router.put('/:serviceId/content/admin', protect, admin, setServiceContent);

router.get('/:id',                  getServiceById);
router.post('/',            protect, admin, createService);
router.put('/:id',          protect, admin, updateService);
router.delete('/:id',       protect, admin, deleteService);

export default router;

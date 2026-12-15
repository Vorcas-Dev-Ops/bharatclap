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
import { protect, admin, checkPermission } from '../middleware/authMiddleware';

const router = express.Router();

// The catalogue proper: reads that the customer app needs stay public, the
// admin views and every write are gated on the canonical `catalog:*` cells so
// the admin UI and the API agree on who may edit the catalogue.
router.get('/',                     getServices);
router.get('/admin', protect, admin, checkPermission('catalog', 'view'), (req, res) => {
  res.locals.catalogAdminView = true;
  return getServices(req, res);
});
router.get('/cache-metrics',        protect, admin, checkPermission('catalog', 'view'), getCatalogCacheMetrics);
router.get('/metrics/prometheus',   getCatalogPrometheusMetrics);
router.get('/booking-overview/:id', getBookingOverviewBundle);

// 076 related-services mapping. Registered before the generic '/:id' route so
// the two-segment paths are never interpreted as a service identifier.
router.get('/:serviceId/related',   getRelatedServices);
router.get('/:serviceId/relations', protect, admin, checkPermission('catalog', 'view'), getServiceRelations);
router.put('/:serviceId/relations', protect, admin, checkPermission('catalog', 'update'), setServiceRelations);
router.patch('/:serviceId/relations/:relationId',  protect, admin, checkPermission('catalog', 'update'), updateServiceRelation);
router.delete('/:serviceId/relations/:relationId', protect, admin, checkPermission('catalog', 'update'), deleteServiceRelation);

// 078 detail content (how-it-works / aftercare / FAQ). Public read is cached;
// the admin pair sits under '/content/admin' so no middleware ever runs on the
// customer path.
router.get('/:serviceId/content',       getServiceContent);
router.get('/:serviceId/content/admin', protect, admin, checkPermission('catalog', 'view'), getServiceContentAdmin);
router.put('/:serviceId/content/admin', protect, admin, checkPermission('catalog', 'update'), setServiceContent);

router.get('/:id',                  getServiceById);
router.post('/',            protect, admin, checkPermission('catalog', 'update'), createService);
router.put('/:id',          protect, admin, checkPermission('catalog', 'update'), updateService);
router.delete('/:id',       protect, admin, checkPermission('catalog', 'update'), deleteService);

export default router;

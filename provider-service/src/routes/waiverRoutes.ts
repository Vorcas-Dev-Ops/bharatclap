import express from 'express';
import { grantWaiver, getWaivers } from '../controllers/waiverController';
import { protect, admin, checkPermission } from '../middleware/authMiddleware';

const router = express.Router();

// A waiver forgives a starter-kit fee to a provider — money. The file used to
// be mounted with NO guard at all, and the gateway proxies `/api/waivers` on
// the public edge (it is not under the gateway's `/api/admin/*` gate), so
// anyone who could reach the gateway could insert a waiver for any provider.
//
// `providers:update` is the same cell the rest of the Starter Kit management
// surface uses, so the admin screen and the API cannot disagree.
router.get('/', protect, admin, checkPermission('providers', 'view'), getWaivers);
router.post('/', protect, admin, checkPermission('providers', 'update'), grantWaiver);

export default router;

import express from 'express';
import { getStarterKits, createStarterKit, updateStarterKit, deleteStarterKit } from '../controllers/starterKitController';
import { protect, admin, checkPermission } from '../middleware/authMiddleware';

const router = express.Router();

// The starter kit CATALOGUE stays public: the provider shop screen
// (`frontend/app/provider/shop`) reads the kit name, price and images, and so
// does the kit purchase flow, before anyone has signed in.
//
// Every WRITE is admin-only. This file used to be mounted with NO guard at
// all, and the gateway proxies `/api/starter-kits` on the public edge — it is
// not under the gateway's `/api/admin/*` gate — so anyone who could reach the
// gateway could set the kit price, its GST or its images, or soft-delete the
// kit. The catalogue is public; the price behind it is not.
//
// `providers:update` is the cell the admin "Provider Starter Kit" screen is
// reachable by, and it is the cell its menu entry (`providers:view`) is
// derived from, so the UI and the API agree on one name.
router.get('/', getStarterKits);
router.post('/', protect, admin, checkPermission('providers', 'update'), createStarterKit);
router.put('/:id', protect, admin, checkPermission('providers', 'update'), updateStarterKit);
router.delete('/:id', protect, admin, checkPermission('providers', 'update'), deleteStarterKit);

export default router;

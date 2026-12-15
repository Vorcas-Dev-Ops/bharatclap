import express from 'express';
import {
  getKitOrders,
  createKitOrder,
  updateKitOrder,
  createDummyOrder,
} from '../controllers/kitOrderController';
import { protect, admin, checkPermission, providerOnly } from '../middleware/authMiddleware';
import { kitOrderLimiter } from '../middleware/kitOrderLimiter';

const router = express.Router();

/**
 * An ADMIN principal reading the list needs the Starter Kit read permission;
 * a PROVIDER reading their own list needs nothing beyond a session.
 *
 * The permission is checked only on the admin branch, because a provider has
 * no `admin_role` and the permission matrix would deny them. `providers:view`
 * is the same cell the Starter Kit menu entry is derived from, so the screen
 * and the API agree on who may see it.
 */
export const adminListGuard = (req: any, res: any, next: any) => {
  const role = String(req.user?.role || '').toLowerCase();
  if (role === 'admin' || role === 'super_admin') {
    return checkPermission('providers', 'view')(req, res, next);
  }
  return next();
};

// The order LIST used to be public and unscoped: the gateway proxies
// `/api/kit-orders` on the public edge, so every kit order on the platform
// (provider code, kit price, status) was readable by anyone who could reach
// the gateway. It now requires a session, and a provider principal only ever
// sees their OWN orders (see `getKitOrders`) — the admin Starter Kit screen
// still sees the full list.
//
// The CHECKOUT is provider-owned. The Flutter shop posts here and the endpoint
// did not exist, so every checkout ended in a 404; the tempting fix was to
// grant `providers:update` to ordinary providers, which would have handed
// every partner an admin capability. Instead the endpoint authenticates the
// provider, derives the provider id from the session, and resolves every
// price from the catalogue on the server.
//
// The remaining WRITES (a status change, the dummy-order helper) are
// admin-only: `providers:update` is the cell the Starter Kit management
// screen is reachable by.
router.get('/', protect, adminListGuard, getKitOrders);
router.post('/', protect, providerOnly, kitOrderLimiter, createKitOrder);
router.post('/dummy', protect, admin, checkPermission('providers', 'update'), createDummyOrder);
router.put('/:id', protect, admin, checkPermission('providers', 'update'), updateKitOrder);

export default router;
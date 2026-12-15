import express from 'express';
import { protect, admin, checkPermission } from '../middleware/authMiddleware';
import {
  createMembership,
  getAllMemberships,
  updateMembership,
  deleteMembership,
  getMembershipUsers,
  getMembershipStats
} from '../controllers/membershipController';

const router = express.Router();

// The public catalogue read stays public — the storefront and the provider
// app both list memberships. Everything that GOVERNS a membership (its
// price, its plan, whether it may be sold) belongs to the subscription
// domain, so the admin reads carry `subscription:view` and the admin writes
// carry `subscription:update` (finance_admin + super_admin) instead of a bare
// `admin` guard that let every admin sub-role rewrite the plan catalogue.
router.get('/', getAllMemberships);

router.post('/', protect, admin, checkPermission('subscription', 'update'), createMembership);
router.get('/stats', protect, admin, checkPermission('subscription', 'view'), getMembershipStats);
router.put('/:id', protect, admin, checkPermission('subscription', 'update'), updateMembership);
router.delete('/:id', protect, admin, checkPermission('subscription', 'update'), deleteMembership);
router.get('/:id/users', protect, admin, checkPermission('subscription', 'view'), getMembershipUsers);

export default router;

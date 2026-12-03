import express from 'express';
import { getRefundPolicy, updateRefundPolicy } from '../controllers/refundPolicyController';
import { protect, admin, checkPermission } from '../middleware/authMiddleware';

const router = express.Router();

// The policy is public read-only (the customer-facing refund page needs it),
// but a WRITE changes the money the platform refunds. It therefore carries the
// same guard as the sibling grace / reschedule policies.
router.get('/', getRefundPolicy);
router.put('/', protect, admin, checkPermission('settings', 'edit'), updateRefundPolicy);

export default router;

import express from 'express';
import { protect, admin, checkPermission } from '../middleware/authMiddleware';
import {
  getGracePolicy,
  listGracePolicyVersions,
  updateGracePolicy,
} from '../controllers/gracePolicyController';

const router = express.Router();

// Read the active policy is public (customers need the fee copy for the countdown
// notice); history + writes are gated behind the canonical settings.edit permission
// (super_admin only) and the write additionally records an audit entry in the
// controller. Mounted at /api/admin/grace-policy in app.ts.
router.get('/', getGracePolicy);
router.get('/versions', protect, admin, listGracePolicyVersions);
router.put('/', protect, admin, checkPermission('settings', 'edit'), updateGracePolicy);

export default router;

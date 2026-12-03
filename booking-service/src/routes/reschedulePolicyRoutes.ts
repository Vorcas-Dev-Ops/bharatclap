import express from 'express';
import { protect, admin } from '../middleware/authMiddleware';
import {
  getReschedulePolicy,
  listReschedulePolicyVersions,
  updateReschedulePolicy,
} from '../controllers/reschedulePolicyController';

const router = express.Router();

// Read the active policy is public-ish (customers need the fee copy); writing
// is admin-only. Mounted at /api/admin/reschedule-policy in app.ts.
router.get('/', getReschedulePolicy);
router.get('/versions', protect, admin, listReschedulePolicyVersions);
router.put('/', protect, admin, updateReschedulePolicy);

export default router;

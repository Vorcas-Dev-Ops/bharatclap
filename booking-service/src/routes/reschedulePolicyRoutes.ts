import express from 'express';
import { protect, admin, checkPermission } from '../middleware/authMiddleware';
import {
  getReschedulePolicy,
  listReschedulePolicyVersions,
  updateReschedulePolicy,
} from '../controllers/reschedulePolicyController';

const router = express.Router();

// Read the active policy is public-ish (customers need the fee copy); writing
// is admin-only. Mounted at /api/admin/reschedule-policy in app.ts.
//
// The WRITE changes the money the platform reschedules against, so it carries
// the same guard as its sibling refund / grace policies: `settings:edit`,
// which no sub-role holds (super_admin only, through the wildcard ceiling).
// It previously carried a bare `admin` guard, which let ANY admin sub-role
// rewrite the reschedule policy while its siblings could not.
router.get('/', getReschedulePolicy);
router.get('/versions', protect, admin, listReschedulePolicyVersions);
router.put('/', protect, admin, checkPermission('settings', 'edit'), updateReschedulePolicy);

export default router;

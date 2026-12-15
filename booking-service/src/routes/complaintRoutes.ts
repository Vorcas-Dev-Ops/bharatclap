import express from 'express';
import { getComplaints, getComplaintsByUserId, submitComplaint, getMyComplaints, getComplaintById, addComplaintMessage, updateComplaintStatus } from '../controllers/complaintController';
import { protect, admin, checkPermission } from '../middleware/authMiddleware';

const router = express.Router();

// The admin queue is a support surface: `complaints:view` to read the list
// and the per-customer view, `complaints:update` to resolve a ticket. Both
// are held by operations_admin and support_admin (the two roles that may
// open the Live Support panel) and by super_admin. They previously carried a
// bare `admin` guard, so finance_admin could read and close customer tickets.
router.route('/')
  .get(protect, admin, checkPermission('complaints', 'view'), getComplaints)
  .post(protect, submitComplaint);

// Support-ticket surfaces for the raiser (order matters: /my before /:id)
router.get('/my', protect, getMyComplaints);
router.get('/:id', protect, getComplaintById);
router.post('/:id/messages', protect, addComplaintMessage);

router.get('/user/:userId', protect, admin, checkPermission('complaints', 'view'), getComplaintsByUserId);

router.put('/:id', protect, admin, checkPermission('complaints', 'update'), updateComplaintStatus);

export default router;

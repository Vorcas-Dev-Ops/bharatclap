import express from 'express';
import { getComplaints, getComplaintsByUserId, submitComplaint, getMyComplaints, getComplaintById, addComplaintMessage, updateComplaintStatus } from '../controllers/complaintController';
import { protect, admin } from '../middleware/authMiddleware';

const router = express.Router();

router.route('/')
  .get(protect, admin, getComplaints)
  .post(protect, submitComplaint);

// Support-ticket surfaces for the raiser (order matters: /my before /:id)
router.get('/my', protect, getMyComplaints);
router.get('/:id', protect, getComplaintById);
router.post('/:id/messages', protect, addComplaintMessage);

router.get('/user/:userId', protect, admin, getComplaintsByUserId);

router.put('/:id', protect, admin, updateComplaintStatus);

export default router;

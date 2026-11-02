import express from 'express';
import {
  checkServiceability,
  getCities,
  joinWaitlist,
  withdrawWaitlist,
} from '../controllers/serviceabilityController';
import { protect } from '../middleware/authMiddleware';

const router = express.Router();

router.get('/',          checkServiceability);
router.get('/cities',    getCities);
router.post('/waitlist', joinWaitlist);                  // optionally authenticated
router.delete('/waitlist/:cityId', protect, withdrawWaitlist); // requires auth (DPDP withdrawal)

export default router;

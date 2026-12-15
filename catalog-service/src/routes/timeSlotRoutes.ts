import express from 'express';
import {
  getTimeSlotRules,
  createTimeSlotRule,
  updateTimeSlotRule,
  deleteTimeSlotRule,
  toggleTimeSlotRule,
  getAvailableTimeSlotsWithSurcharges,
  simulateRuleEvaluation
} from '../controllers/timeSlotController';
import { protect, admin, checkPermission } from '../middleware/authMiddleware';

const router = express.Router();

// `/available` stays PUBLIC: the customer booking flow prices a slot from the
// active rules (peak surcharge / discount) before anyone signs in.
//
// The rule LIST and every write are ADMIN + `catalog:*`. They used to be
// mounted with NO guard at all, so the pricing rules — money — could be
// created, edited, archived, toggled or simulated by anyone who could reach
// the gateway; `/api/timeslot-rules` is not under the gateway's `/api/admin/*`
// gate, so there was no second line of defence.
router.get('/', protect, admin, checkPermission('catalog', 'view'), getTimeSlotRules);
router.get('/available', getAvailableTimeSlotsWithSurcharges);
router.post('/admin/simulate', protect, admin, checkPermission('catalog', 'update'), simulateRuleEvaluation);
router.post('/', protect, admin, checkPermission('catalog', 'update'), createTimeSlotRule);
router.put('/:id', protect, admin, checkPermission('catalog', 'update'), updateTimeSlotRule);
router.delete('/:id', protect, admin, checkPermission('catalog', 'update'), deleteTimeSlotRule);
router.patch('/:id/toggle', protect, admin, checkPermission('catalog', 'update'), toggleTimeSlotRule);

export default router;

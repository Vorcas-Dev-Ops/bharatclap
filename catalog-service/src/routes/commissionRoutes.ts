import express from 'express';
import { getCommissions, createCommission, bulkUpdateCommissions, updateCommission, deleteCommission } from '../controllers/commissionController';
import { protect, admin, checkPermission } from '../middleware/authMiddleware';

const router = express.Router();

// Legacy commission table — the same money surface as the fee/commission
// engine, so it carries the same `fee_rules:*` cells.
router.get('/',               protect, admin, checkPermission('fee_rules', 'view'), getCommissions);
router.post('/',              protect, admin, checkPermission('fee_rules', 'update'), createCommission);
router.put('/bulk-update',    protect, admin, checkPermission('fee_rules', 'update'), bulkUpdateCommissions);
router.put('/:id',            protect, admin, checkPermission('fee_rules', 'update'), updateCommission);
router.delete('/:id',         protect, admin, checkPermission('fee_rules', 'update'), deleteCommission);

export default router;

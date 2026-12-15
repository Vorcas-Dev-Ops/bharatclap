// ponytail: Fee Rule Routes for maker-checker governance panel
import express from 'express';
import { FeeRuleController } from '../controllers/feeRuleController';
import { protect, admin, checkPermission } from '../middleware/authMiddleware';

const router = express.Router();

// City Master
router.get('/cities', protect, admin, checkPermission('fee_rules', 'view'), FeeRuleController.getCities);

// Rules matrix & historical audits
router.get('/matrix', protect, admin, checkPermission('fee_rules', 'view'), FeeRuleController.getActiveMatrix);
router.get('/history/:ruleKey', protect, admin, checkPermission('fee_rules', 'view'), FeeRuleController.getRuleHistory);
router.get('/audit', protect, admin, checkPermission('fee_rules', 'view'), FeeRuleController.getAuditLogs);
router.get('/audit/export', protect, admin, checkPermission('fee_rules', 'view'), FeeRuleController.exportAuditLogs);

// Simulator & Previews
router.post('/preview-impact', protect, admin, checkPermission('fee_rules', 'view'), FeeRuleController.previewImpact);
router.post('/simulate', protect, admin, checkPermission('fee_rules', 'view'), FeeRuleController.simulateResolution);

// Background Maintenance Jobs Trigger
router.post('/maintenance/run', protect, admin, checkPermission('fee_rules', 'update'), FeeRuleController.runMaintenance);

// Maker-Checker Proposals Flow
router.get('/proposals', protect, admin, checkPermission('fee_rules', 'view'), FeeRuleController.getProposals);
router.get('/proposals/:id', protect, admin, checkPermission('fee_rules', 'view'), FeeRuleController.getProposalById);
router.post('/proposals', protect, admin, checkPermission('fee_rules', 'update'), FeeRuleController.createProposal);
router.post('/proposals/bulk', protect, admin, checkPermission('fee_rules', 'update'), FeeRuleController.createBulkProposal);
router.post('/proposals/:id/approve', protect, admin, checkPermission('fee_rules', 'update'), FeeRuleController.approveProposal);
router.post('/proposals/:id/reject', protect, admin, checkPermission('fee_rules', 'update'), FeeRuleController.rejectProposal);
router.post('/proposals/:id/withdraw', protect, admin, checkPermission('fee_rules', 'update'), FeeRuleController.withdrawProposal);

export default router;

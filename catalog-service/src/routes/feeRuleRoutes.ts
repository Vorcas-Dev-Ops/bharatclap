// ponytail: Fee Rule Routes for maker-checker governance panel
import express from 'express';
import { FeeRuleController } from '../controllers/feeRuleController';
import { protect, admin } from '../middleware/authMiddleware';

const router = express.Router();

// City Master
router.get('/cities', protect, admin, FeeRuleController.getCities);

// Rules matrix & historical audits
router.get('/matrix', protect, admin, FeeRuleController.getActiveMatrix);
router.get('/history/:ruleKey', protect, admin, FeeRuleController.getRuleHistory);
router.get('/audit', protect, admin, FeeRuleController.getAuditLogs);
router.get('/audit/export', protect, admin, FeeRuleController.exportAuditLogs);

// Simulator & Previews
router.post('/preview-impact', protect, admin, FeeRuleController.previewImpact);
router.post('/simulate', protect, admin, FeeRuleController.simulateResolution);

// Background Maintenance Jobs Trigger
router.post('/maintenance/run', protect, admin, FeeRuleController.runMaintenance);

// Maker-Checker Proposals Flow
router.get('/proposals', protect, admin, FeeRuleController.getProposals);
router.get('/proposals/:id', protect, admin, FeeRuleController.getProposalById);
router.post('/proposals', protect, admin, FeeRuleController.createProposal);
router.post('/proposals/bulk', protect, admin, FeeRuleController.createBulkProposal);
router.post('/proposals/:id/approve', protect, admin, FeeRuleController.approveProposal);
router.post('/proposals/:id/reject', protect, admin, FeeRuleController.rejectProposal);
router.post('/proposals/:id/withdraw', protect, admin, FeeRuleController.withdrawProposal);

export default router;

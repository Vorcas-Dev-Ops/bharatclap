import express from 'express';
import {
  createCampaign,
  sendTestNotification,
  getCampaigns,
  getScheduledCampaigns,
  sendCampaignNow,
  estimateAudience,
  getTestTargets,
  updateCampaign,
  deleteCampaign,
  getTemplates,
  createTemplate,
  updateTemplate,
  deleteTemplate,
  trackNotificationOpen,
  registerDeviceToken,
} from '../controllers/campaignController';
import { protect, admin, checkPermission } from '../middleware/authMiddleware';

const router = express.Router();

// Mobile Apps Analytics & Device Registration (Customer & Partner apps)
// track-open records who opened a campaign, so it must be authenticated.
router.post('/track-open', protect, trackNotificationOpen);
router.post('/register-token', protect, registerDeviceToken);

// All campaign operations are protected & admin-accessible
router.use(['/campaigns', '/templates', '/test-targets', '/send-test'], protect, admin);

// Campaigns
router.get('/campaigns', checkPermission('notifications', 'view'), getCampaigns);
router.get('/campaigns/scheduled', checkPermission('notifications', 'view'), getScheduledCampaigns);
router.post('/campaigns', checkPermission('notifications', 'update'), createCampaign);
router.post('/campaigns/test', checkPermission('notifications', 'update'), sendTestNotification);
router.post('/send-test', checkPermission('notifications', 'update'), sendTestNotification);
router.get('/campaigns/estimate', checkPermission('notifications', 'view'), estimateAudience);
router.post('/campaigns/estimate', checkPermission('notifications', 'view'), estimateAudience);
router.post('/campaigns/:id/send-now', checkPermission('notifications', 'update'), sendCampaignNow);
router.put('/campaigns/:id', checkPermission('notifications', 'update'), updateCampaign);
router.delete('/campaigns/:id', checkPermission('notifications', 'update'), deleteCampaign);

// Test targets
router.get('/test-targets', checkPermission('notifications', 'view'), getTestTargets);

// Templates
router.get('/templates', checkPermission('notifications', 'view'), getTemplates);
router.post('/templates', checkPermission('notifications', 'update'), createTemplate);
router.put('/templates/:id', checkPermission('notifications', 'update'), updateTemplate);
router.delete('/templates/:id', checkPermission('notifications', 'update'), deleteTemplate);

export default router;

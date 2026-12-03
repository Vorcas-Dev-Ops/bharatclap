import { Router } from 'express';
import { DashboardController } from '../controllers/dashboard.controller';
import { requirePermission } from '../middlewares/permissionMiddleware';
import { AdminPermission } from '../types/permissions';

const router = Router();

// GET /api/v1/admin/dashboard & GET /api/v1/admin/dashboard/stats
router.get('/', requirePermission(AdminPermission.DASHBOARD_VIEW), DashboardController.getDashboardMetrics);
router.get('/stats', requirePermission(AdminPermission.DASHBOARD_VIEW), DashboardController.getDashboardMetrics);

export default router;

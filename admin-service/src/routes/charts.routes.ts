import { Router } from 'express';
import { ChartsController } from '../controllers/charts.controller';
import { requirePermission } from '../middlewares/permissionMiddleware';
import { AdminPermission } from '../types/permissions';

const router = Router();

router.get('/revenue-chart', requirePermission(AdminPermission.CHART_VIEW), ChartsController.getRevenueChart);
router.get('/booking-chart', requirePermission(AdminPermission.CHART_VIEW), ChartsController.getBookingChart);
router.get('/order-status', requirePermission(AdminPermission.CHART_VIEW), ChartsController.getOrderStatusChart);
router.get('/service-distribution', requirePermission(AdminPermission.CHART_VIEW), ChartsController.getServiceDistributionChart);
router.get('/provider-performance', requirePermission(AdminPermission.CHART_VIEW), ChartsController.getProviderPerformanceChart);
router.get('/peak-time-heatmap', requirePermission(AdminPermission.CHART_VIEW), ChartsController.getPeakTimeHeatmapChart);
router.get('/recent-reviews', requirePermission(AdminPermission.CHART_VIEW), ChartsController.getRecentReviewsChart);

export default router;

import { Router } from 'express';
import { FinanceController } from '../controllers/finance.controller';
import { requirePermission } from '../middlewares/permissionMiddleware';
import { AdminPermission } from '../types/permissions';

const router = Router();

// GET /api/v1/admin/finance/dashboard
router.get('/dashboard', requirePermission(AdminPermission.FINANCE_VIEW), FinanceController.getFinanceDashboard);

// Finance & Revenue read surfaces (Phase 1). Each endpoint is guarded by its OWN
// granular key — no broad finance-view catch-all (Correction C). The global
// auditLoggerMiddleware (app.ts) already records actor/timestamp/record for
// every request here. Routes are declared before any '/:id' pattern so a
// parameterized route can never shadow a named one.
router.get('/overview', requirePermission(AdminPermission.FINANCE_OVERVIEW_VIEW), FinanceController.getFinanceOverview);
router.get('/revenue', requirePermission(AdminPermission.FINANCE_REVENUE_VIEW), FinanceController.getFinanceRevenue);
router.get('/categories', requirePermission(AdminPermission.FINANCE_REVENUE_VIEW), FinanceController.getFinanceCategories);
router.get('/provider-earnings', requirePermission(AdminPermission.FINANCE_PROVIDER_EARNINGS_VIEW), FinanceController.getFinanceProviderEarnings);
router.get('/transactions', requirePermission(AdminPermission.FINANCE_TRANSACTIONS_VIEW), FinanceController.getFinanceTransactions);

export default router;

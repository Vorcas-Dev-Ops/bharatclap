import { Request, Response } from 'express';
import { FinanceService } from '../services/finance.service';
import { FinanceOverviewService } from '../services/financeOverview.service';
import { resolveFinanceDateRange } from '../utils/financeDateRange';
import { sendInternalServerError } from '../utils/errorResponse';
import { Logger } from '../logger/logger';

// A downstream 401/403 must NOT degrade into a 500 or an empty report — an
// authorization failure propagates with its own status (acceptance gate 9).
const upstreamAuthFailure = (err: any): number | null => {
  const status = err?.response?.status;
  return status === 401 || status === 403 ? status : null;
};

const authFail = (req: Request, res: Response, status: number, err: any): void => {
  Logger.warn('[ADMIN-FINANCE] downstream authorization failure propagated', {
    url: req.url,
    status,
    adminId: (req as any).user?.id,
    correlationId: (req as any).correlationId,
  });
  res.status(status).json({
    success: false,
    message: status === 401
      ? 'Unauthorized: finance read requires a valid admin session'
      : 'Forbidden: your role does not grant this finance view',
    errorCode: status === 401 ? 'UNAUTHENTICATED' : 'FORBIDDEN_PERMISSION',
    correlationId: (req as any).correlationId || `corr_${Date.now()}`,
    timestamp: new Date().toISOString(),
  });
};

// Shared per-request context: the resolved [from,to) window + the admin's own
// bearer forwarded downstream so each service re-derives permission from the
// LIVE record (Correction C). The bearer keeps the `Bearer ` scheme that the
// downstream `protect` middleware requires.
const financeCtx = (req: Request) => {
  const range = resolveFinanceDateRange({
    preset: req.query.preset as string,
    from: req.query.from as string,
    to: req.query.to as string,
    tz: req.query.tz as string,
  });
  const token = (req as any).accessToken;
  const authorization = token ? `Bearer ${token}` : undefined;
  return { range, authorization };
};

const okEnvelope = (req: Request, data: any) => ({
  success: true,
  message: 'Finance read surface loaded',
  timestamp: new Date().toISOString(),
  correlationId: (req as any).correlationId || `corr_${Date.now()}`,
  data,
});

export class FinanceController {
  static async getFinanceDashboard(req: Request, res: Response): Promise<void> {
    try {
      const data = await FinanceService.getFinanceMetrics((req as any).accessToken);
      res.status(200).json({
        success: true,
        message: 'Finance Dashboard metrics loaded successfully',
        timestamp: new Date().toISOString(),
        correlationId: (req as any).correlationId || `corr_${Date.now()}`,
        data
      });
    } catch (err: any) {
      sendInternalServerError(req, res, 'Failed to load Finance metrics', err, 'FINANCE_ERROR');
    }
  }

  // GET /api/v1/admin/finance/overview → FINANCE_OVERVIEW_VIEW
  static async getFinanceOverview(req: Request, res: Response): Promise<void> {
    try {
      const { range, authorization } = financeCtx(req);
      const data = await FinanceOverviewService.getOverview(range, authorization);
      res.status(200).json(okEnvelope(req, data));
    } catch (err: any) {
      const fail = upstreamAuthFailure(err);
      if (fail) return authFail(req, res, fail, err);
      sendInternalServerError(req, res, 'Failed to load finance overview', err, 'FINANCE_OVERVIEW_ERROR');
    }
  }

  // GET /api/v1/admin/finance/revenue → FINANCE_REVENUE_VIEW
  static async getFinanceRevenue(req: Request, res: Response): Promise<void> {
    try {
      const { range, authorization } = financeCtx(req);
      const data = await FinanceOverviewService.getRevenue(range, authorization);
      res.status(200).json(okEnvelope(req, data));
    } catch (err: any) {
      const fail = upstreamAuthFailure(err);
      if (fail) return authFail(req, res, fail, err);
      sendInternalServerError(req, res, 'Failed to load finance revenue', err, 'FINANCE_REVENUE_ERROR');
    }
  }

  // GET /api/v1/admin/finance/provider-earnings → FINANCE_PROVIDER_EARNINGS_VIEW
  static async getFinanceProviderEarnings(req: Request, res: Response): Promise<void> {
    try {
      const { range, authorization } = financeCtx(req);
      const data = await FinanceOverviewService.getProviderEarnings(range, authorization);
      res.status(200).json(okEnvelope(req, data));
    } catch (err: any) {
      const fail = upstreamAuthFailure(err);
      if (fail) return authFail(req, res, fail, err);
      sendInternalServerError(req, res, 'Failed to load provider earnings', err, 'FINANCE_PROVIDER_EARNINGS_ERROR');
    }
  }

  // GET /api/v1/admin/finance/categories → FINANCE_REVENUE_VIEW
  static async getFinanceCategories(req: Request, res: Response): Promise<void> {
    try {
      const { range, authorization } = financeCtx(req);
      const data = await FinanceOverviewService.getCategories(range, authorization);
      res.status(200).json(okEnvelope(req, data));
    } catch (err: any) {
      const fail = upstreamAuthFailure(err);
      if (fail) return authFail(req, res, fail, err);
      sendInternalServerError(req, res, 'Failed to load category revenue', err, 'FINANCE_CATEGORIES_ERROR');
    }
  }

  // GET /api/v1/admin/finance/transactions → FINANCE_TRANSACTIONS_VIEW
  static async getFinanceTransactions(req: Request, res: Response): Promise<void> {
    try {
      const { range, authorization } = financeCtx(req);
      const page = Math.max(1, Number(req.query.page) || 1);
      const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
      const data = await FinanceOverviewService.getTransactions(range, page, limit, authorization);
      res.status(200).json(okEnvelope(req, data));
    } catch (err: any) {
      const fail = upstreamAuthFailure(err);
      if (fail) return authFail(req, res, fail, err);
      sendInternalServerError(req, res, 'Failed to load finance transactions', err, 'FINANCE_TRANSACTIONS_ERROR');
    }
  }
}

import { CacheService } from '../cache/cache.service';
import { CacheKeys } from '../cache/cacheKeys';
import { CacheTTL } from '../cache/cacheTTL';
import { PaymentClient } from '../clients/payment.client';
import { RefundClient } from '../clients/refund.client';

/**
 * Finance metrics are aggregated LIVE from payment-service and
 * refund-service. Fields with no authoritative source are reported as
 * null with sources flags — the dashboard never shows fabricated KPIs.
 */
export class FinanceService {
  static async getFinanceMetrics(authorization?: string) {
    const cacheKey = CacheKeys.financeMetrics(authorization ? 'auth' : 'anon');
    const cached = await CacheService.get(cacheKey);
    if (cached) return cached;

    const [revenue, collections, refundStats] = await Promise.all([
      PaymentClient.getVerifiedRevenueMetrics(authorization),
      PaymentClient.getAdminCollectionMetrics(authorization),
      RefundClient.getRefundStats(authorization),
    ]);

    const metrics = collections?.metrics || {};
    const dto = {
      // Authoritative payment.payments aggregates (Captured)
      totalRevenue: revenue?.totalRevenue ?? null,
      transactionCount: revenue?.count ?? null,
      paymentMethodBreakdown: revenue?.paymentMethodBreakdown ?? [],
      // Provider collection / COD metrics
      totalProviderCollections: metrics.totalProviderCollections ?? null,
      cashPendingRemittance: metrics.cashPendingRemittance ?? null,
      pendingConfirmations: metrics.pendingConfirmationsCount ?? null,
      paymentDisputes: metrics.disputesCount ?? null,
      // Refund queue from refund-service stats
      refundQueue: refundStats?.pending ?? refundStats?.pendingCount ?? null,
      // No authoritative source in this deployment — surfaced as unavailable
      // rather than fabricated (gst/tds/tcs come from statutory accounting,
      // wallet liabilities from a customer-wallet service that does not exist yet)
      gstCollected: null,
      tdsDeducted: null,
      tcsDeducted: null,
      pendingSettlements: null,
      walletLiabilities: null,
      sources: {
        payments: !!revenue,
        collections: !!collections,
        refunds: !!refundStats,
      },
      generatedAt: new Date().toISOString(),
    };

    await CacheService.set(cacheKey, dto, CacheTTL.FINANCE_DASHBOARD);
    return dto;
  }
}

import { Money } from '@bharatclap/shared';
import { BookingClient } from '../clients/booking.client';
import { PaymentClient } from '../clients/payment.client';
import { ProviderClient } from '../clients/provider.client';
import { RefundClient } from '../clients/refund.client';
import { CatalogClient } from '../clients/catalog.client';
import { ResolvedRange } from '../utils/financeDateRange';

/**
 * financeOverview — the admin BFF composition layer (plan Step 3).
 *
 * It NEVER computes a financial value from raw source rows itself and NEVER
 * lets one service read another's schema: every number is fetched from its
 * OWNING service and combined here with canonical decimal Money (Correction B,
 * Correction E). Composition is by id across services, in the BFF.
 *
 * Null discipline (acceptance gates 8 & 9):
 *   - a client method returns `null` when a service is UNREACHABLE ⇒ that
 *     metric is reported as unavailable (`null`), never coerced to 0;
 *   - a client method THROWS on 401/403 ⇒ the whole request aborts, so an
 *     authorization failure can never degrade into an empty/zero report.
 *
 * Profit (Correction E): profit = recognized revenue − SUPPORTED recognized
 * expenses. BharatClap has an authoritative gateway-fee expense source only if
 * payment-service reports one; otherwise profit is "not fully calculated"
 * (null), and revenue is never relabelled as profit.
 */

type Nullable<T> = T | null;

const money = (v: any): Money => Money.from(v == null ? 0 : String(v));
const pg = (v: any): string => money(v).toPg();

// A metric that is present (never `null` for a real zero) vs genuinely
// unavailable. When a source is missing, its derived metrics are unavailable.
const unavailable = (available: boolean, valueFn: () => string): Nullable<string> =>
  available ? valueFn() : null;

export class FinanceOverviewService {
  // Revenue + collections + refunds + profit, with explicit date basis + sources.
  static async getRevenue(range: ResolvedRange, authorization?: string) {
    const [bookingRev, collections, refunds] = await Promise.all([
      BookingClient.getFinanceRevenueComponents({ from: range.from, to: range.to, tz: range.tz }, authorization),
      PaymentClient.getFinanceCollections({ from: range.from, to: range.to, tz: range.tz }, authorization),
      RefundClient.getFinanceRefundSummary({ from: range.from, to: range.to, tz: range.tz }, authorization),
    ]);

    const revOk = !!bookingRev;
    const colOk = !!collections;
    const refOk = !!refunds;

    const platformFeeRevenue = revOk ? pg(bookingRev.lanes.platformFeeRevenue) : null;
    const commissionRevenue = revOk ? pg(bookingRev.lanes.commissionRevenue) : null;
    // Recognized BharatClap revenue = platform fee (ex-GST) + commission (ex-GST).
    // GST/TDS/TCS are excluded by construction (they live in `liabilities`).
    const recognizedRevenue = revOk
      ? money(bookingRev.lanes.platformFeeRevenue).add(money(bookingRev.lanes.commissionRevenue)).toPg()
      : null;

    const capturedCollections = colOk ? pg(collections.capturedCollections.amount) : null;
    const refunded = refOk ? pg(refunds.completed.amount) : null;
    // Net collected = captured − refunded (a CASH-movement view), distinct from
    // revenue. Refund is subtracted here, not from recognized revenue above.
    const netCollected = colOk && refOk
      ? money(collections.capturedCollections.amount).sub(money(refunds.completed.amount)).toPg()
      : null;

    // Profit only when BOTH revenue and a supported expense source exist.
    const gatewayFee = collections && collections.gatewayFeeExpense;
    const expenseSupported = !!(gatewayFee && gatewayFee.available);
    const profit = revOk && expenseSupported
      ? money(recognizedRevenue as string).sub(money(gatewayFee.amount)).toPg()
      : null;

    return {
      period: { from: range.from, to: range.to, tz: range.tz, preset: range.preset },
      dateBasis: {
        revenue: 'financial_application_ts (booking snapshot)',
        collections: 'payment_capture_ts (updated_at proxy)',
        refunds: 'refund_completion_ts',
      },
      revenue: {
        recognizedRevenue: unavailable(revOk, () => recognizedRevenue as string),
        platformFeeRevenue: unavailable(revOk, () => platformFeeRevenue as string),
        commissionRevenue: unavailable(revOk, () => commissionRevenue as string),
        grossServiceValue: revOk ? pg(bookingRev.lanes.grossServiceValue) : null,
        customerPayable: revOk ? pg(bookingRev.lanes.customerPayable) : null,
        bookingCount: revOk ? Number(bookingRev.bookingCount || 0) : null,
        monthly: revOk ? bookingRev.monthly : null,
      },
      // GST / TDS / TCS shown as liabilities, NEVER inside revenue/profit.
      liabilities: revOk
        ? { gstTotal: pg(bookingRev.liabilities.gstTotal), tds: pg(bookingRev.liabilities.tds), tcs: pg(bookingRev.liabilities.tcs) }
        : null,
      collections: {
        capturedCollections: unavailable(colOk, () => capturedCollections as string),
        capturedCount: colOk ? Number(collections.capturedCollections.count || 0) : null,
        netCollected: colOk && refOk ? netCollected : null,
      },
      refunds: {
        completed: refOk ? { count: Number(refunds.completed.count || 0), amount: pg(refunds.completed.amount) } : null,
        pending: refOk ? { count: Number(refunds.pending.count || 0), amount: pg(refunds.pending.amount) } : null,
      },
      profit: {
        value: profit,
        fullyCalculated: profit !== null,
        gatewayFeeExpense: gatewayFee ? { amount: gatewayFee.available ? pg(gatewayFee.amount) : null, available: !!gatewayFee.available } : null,
        note: profit !== null
          ? 'Recognized revenue minus supported recognized expenses.'
          : 'Profit not fully calculated: no authoritative gateway-fee expense source in this period.',
      },
      sources: { bookingRevenue: revOk, paymentCollections: colOk, refunds: refOk },
    };
  }

  // Provider earnings: distinct lanes; payable is NOT revenue.
  static async getProviderEarnings(range: ResolvedRange, authorization?: string) {
    const earnings = await ProviderClient.getEarningsSummary({ from: range.from, to: range.to, tz: range.tz }, authorization);
    if (!earnings) {
      return {
        period: { from: range.from, to: range.to, tz: range.tz, preset: range.preset },
        dateBasis: { earnings: 'settlement_eligibility_ts', paid: 'payout_completion_ts' },
        data: null,
        sources: { providerEarnings: false },
      };
    }
    return {
      period: { from: range.from, to: range.to, tz: range.tz, preset: range.preset },
      dateBasis: earnings.dateBasis,
      data: {
        settlementCount: Number(earnings.settlementCount || 0),
        grossServiceValue: pg(earnings.lanes.grossServiceValue),
        commission: pg(earnings.lanes.commission),
        gstOnCommission: pg(earnings.lanes.gstOnCommission),
        tds: pg(earnings.lanes.tds),
        tcs: pg(earnings.lanes.tcs),
        refundAdjustment: pg(earnings.lanes.refundAdjustment),
        netPayableOwed: pg(earnings.lanes.netPayableOwed),
        paid: pg(earnings.lanes.paid),
        pendingPayout: pg(earnings.lanes.pendingPayout),
        payoutStatus: earnings.payoutStatus,
      },
      sources: { providerEarnings: true },
    };
  }

  // Category revenue: booking per-subservice rollup composed with catalog
  // category names; unmapped ids go to an explicit 'Unclassified' bucket.
  static async getCategories(range: ResolvedRange, authorization?: string) {
    const byCategory = await BookingClient.getFinanceByCategory({ from: range.from, to: range.to, tz: range.tz }, authorization);
    if (!byCategory) {
      return {
        period: { from: range.from, to: range.to, tz: range.tz, preset: range.preset },
        categories: null,
        catalog: false,
        sources: { bookingCategory: false, catalog: false },
      };
    }

    const subserviceIds = (byCategory.bySubservice || []).map((r: any) => r.subserviceId).filter(Boolean);
    const catMap = await CatalogClient.getCategoriesForSubservices(subserviceIds);
    const catalogOk = catMap !== null; // null ⇒ catalog unreachable, mapping unavailable

    // Aggregate the per-subservice lanes into per-category buckets.
    const buckets: Record<string, any> = {};
    let unclassified = 0;
    for (const r of byCategory.bySubservice) {
      const mapping = catMap ? catMap[String(r.subserviceId)] : undefined;
      // catalogOk but no mapping ⇒ Unclassified (gate 7). !catalogOk ⇒ cannot
      // resolve, so every row stays Unclassified with a source flag, never
      // silently dropped.
      const key = mapping ? mapping.categoryId : '__unclassified__';
      if (!mapping) unclassified++;
      if (!buckets[key]) {
        buckets[key] = {
          categoryId: mapping ? mapping.categoryId : null,
          categoryName: mapping ? mapping.categoryName : 'Unclassified',
          bookingCount: 0,
          gross: Money.zero(), pf: Money.zero(), comm: Money.zero(), gst: Money.zero(), tds: Money.zero(), tcs: Money.zero(), payable: Money.zero(), providerNet: Money.zero(),
        };
      }
      const b = buckets[key];
      b.bookingCount += Number(r.bookingCount || 0);
      b.gross = b.gross.add(money(r.grossServiceValue));
      b.pf = b.pf.add(money(r.platformFeeRevenue));
      b.comm = b.comm.add(money(r.commissionRevenue));
      b.gst = b.gst.add(money(r.platformFeeGst)).add(money(r.commissionGst)).add(money(r.serviceGst));
      b.tds = b.tds.add(money(r.tds));
      b.tcs = b.tcs.add(money(r.tcs));
      b.payable = b.payable.add(money(r.customerPayable));
      b.providerNet = b.providerNet.add(money(r.providerNet));
    }

    const categories = Object.values(buckets)
      .map((b: any) => ({
        categoryId: b.categoryId,
        categoryName: b.categoryName,
        bookingCount: b.bookingCount,
        recognizedRevenue: b.pf.add(b.comm).toPg(),
        platformFeeRevenue: b.pf.toPg(),
        commissionRevenue: b.comm.toPg(),
        gstTotal: b.gst.toPg(),
        tds: b.tds.toPg(),
        tcs: b.tcs.toPg(),
        grossServiceValue: b.gross.toPg(),
        customerPayable: b.payable.toPg(),
        providerNet: b.providerNet.toPg(),
      }))
      .sort((a, b) => Number(money(b.recognizedRevenue).toNumber()) - Number(money(a.recognizedRevenue).toNumber()));

    return {
      period: { from: range.from, to: range.to, tz: range.tz, preset: range.preset },
      dateBasis: 'financial_application_ts (same basis as revenue)',
      catalogAvailable: catalogOk,
      unclassifiedCount: unclassified,
      categories,
      sources: { bookingCategory: true, catalog: catalogOk },
    };
  }

  // Transactions: booking rows (booking schema) with capture + refund state
  // merged from payment-service and refund-service by booking id (Correction B).
  static async getTransactions(range: ResolvedRange, page: number, limit: number, authorization?: string) {
    const tx = await BookingClient.getFinanceTransactions({ from: range.from, to: range.to, tz: range.tz, page, limit }, authorization);
    if (!tx) {
      return {
        period: { from: range.from, to: range.to, tz: range.tz, preset: range.preset },
        rows: null, pagination: { page, limit, total: 0, pages: 0 },
        captureAvailable: false, refundAvailable: false,
        sources: { bookingTransactions: false, paymentCapture: false, refunds: false },
      };
    }

    const ids = (tx.rows || []).map((r: any) => String(r.bookingId)).filter(Boolean);
    const [capture, refund] = await Promise.all([
      PaymentClient.getFinanceCaptureState(ids, authorization),
      RefundClient.getFinanceRefundState(ids, authorization),
    ]);

    const rows = (tx.rows || []).map((r: any) => {
      const cap = capture ? capture.byBookingId[String(r.bookingId)] : null;
      const ref = refund ? refund.byBookingId[String(r.bookingId)] : null;
      return {
        ...r,
        // null when the owning service is unavailable — never defaulted.
        captured: cap ? cap.captured : null,
        capturedAmount: cap ? cap.capturedAmount : null,
        capturedAt: cap ? cap.capturedAt : null,
        capturePaymentMethod: cap ? cap.paymentMethod : null,
        refunded: ref ? ref.refunded : null,
        refundedAmount: ref ? ref.refundedAmount : null,
        refundPending: ref ? ref.pending : null,
      };
    });

    return {
      period: { from: range.from, to: range.to, tz: range.tz, preset: range.preset },
      dateBasis: tx.dateBasis,
      rows,
      pagination: tx.pagination,
      captureAvailable: capture !== null,
      refundAvailable: refund !== null,
      sources: { bookingTransactions: true, paymentCapture: capture !== null, refunds: refund !== null },
    };
  }

  // Overview: the section-2 cards A–I, composed from the same building blocks
  // so screen and PDF (Phase 3) read one source.
  static async getOverview(range: ResolvedRange, authorization?: string) {
    const [revenue, provider, categories] = await Promise.all([
      this.getRevenue(range, authorization),
      this.getProviderEarnings(range, authorization),
      this.getCategories(range, authorization),
    ]);

    const topCategories = (categories.categories || []).slice(0, 5).map((c: any) => ({
      categoryName: c.categoryName,
      recognizedRevenue: c.recognizedRevenue,
    }));

    return {
      period: revenue.period,
      dateBasis: revenue.dateBasis,
      cards: {
        customerCollections: revenue.collections,
        netCollected: revenue.collections.netCollected,
        bharatClapRevenue: revenue.revenue.recognizedRevenue,
        platformFeeRevenue: revenue.revenue.platformFeeRevenue,
        commissionRevenue: revenue.revenue.commissionRevenue,
        taxLiabilities: revenue.liabilities,
        providerEarnings: provider.data
          ? { netPayableOwed: provider.data.netPayableOwed, paid: provider.data.paid, pendingPayout: provider.data.pendingPayout }
          : null,
        refunds: revenue.refunds,
        profit: revenue.profit,
      },
      revenue,
      provider,
      categories: { ...categories, topCategories },
      sources: {
        ...revenue.sources,
        ...provider.sources,
        ...categories.sources,
      },
      generatedAt: new Date().toISOString(),
    };
  }
}

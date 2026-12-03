"use client";

import React, { useState } from 'react';
import { IndianRupee, Wallet, Percent, Users, Receipt, TrendingUp, ArrowDownLeft } from 'lucide-react';
import FinanceDateFilterBar from './FinanceDateFilterBar';
import FinanceKpiCard from './FinanceKpiCard';
import FinanceGate from './FinanceGate';
import { useFinanceData } from './useFinanceData';
import {
  DEFAULT_DATE_FILTER,
  FinanceDateFilter,
  toQueryParams,
  formatMoney,
  formatCount,
  OverviewResponse,
  isUnavailable,
} from '@/lib/finance';

// Section-2 overview cards A–I. Every figure is composed by the admin BFF from
// its owning service; GST/TDS/TCS are shown as LIABILITIES (never folded into
// revenue/profit) and profit self-labels when expenses are unsupported.
export default function FinanceOverview() {
  const [filter, setFilter] = useState<FinanceDateFilter>(DEFAULT_DATE_FILTER);
  const { data, loading, errorStatus, errorMessage, refetch } = useFinanceData<OverviewResponse>(
    '/v1/admin/finance/overview',
    toQueryParams(filter)
  );

  const revenue = data?.revenue;
  const provider = data?.provider?.data;
  const basis = data?.dateBasis;

  return (
    <div className="space-y-5 animate-in fade-in duration-300">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div>
          <h2 className="text-2xl font-black text-slate-900 tracking-tight">Finance &amp; Revenue — Overview</h2>
          <p className="text-[11px] font-bold text-slate-500 mt-0.5">
            Revenue, collections, provider earnings, tax liabilities and refunds across every service, in one period.
          </p>
        </div>
      </div>

      <FinanceDateFilterBar value={filter} onChange={setFilter} />

      <FinanceGate section="overview" loading={loading} errorStatus={errorStatus} errorMessage={errorMessage} onRetry={refetch}>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
          {/* A. Customer collections */}
          <FinanceKpiCard
            label="Customer Collections"
            value={formatMoney(revenue?.collections.capturedCollections)}
            sublabel={revenue ? `${formatCount(revenue.collections.capturedCount)} captured payments` : undefined}
            dateBasis={basis?.collections}
            unavailable={isUnavailable(revenue?.collections.capturedCollections)}
            tone="default"
            icon={<ArrowDownLeft size={16} />}
          />
          {/* B. Net collected */}
          <FinanceKpiCard
            label="Net Collected"
            value={formatMoney(revenue?.collections.netCollected)}
            sublabel="Captured − refunded (cash view)"
            dateBasis={basis?.collections}
            unavailable={isUnavailable(revenue?.collections.netCollected)}
            tone="default"
            icon={<Wallet size={16} />}
          />
          {/* C. BharatClap revenue */}
          <FinanceKpiCard
            label="BharatClap Revenue"
            value={formatMoney(revenue?.revenue.recognizedRevenue)}
            sublabel={revenue ? `${formatCount(revenue.revenue.bookingCount)} bookings` : undefined}
            dateBasis={basis?.revenue}
            unavailable={isUnavailable(revenue?.revenue.recognizedRevenue)}
            tone="revenue"
            icon={<IndianRupee size={16} />}
            drillTo="/admin/finance/revenue"
            drillLabel="Revenue detail"
          />
          {/* D. Platform fee revenue */}
          <FinanceKpiCard
            label="Platform Fee Revenue"
            value={formatMoney(revenue?.revenue.platformFeeRevenue)}
            sublabel="Ex-GST"
            dateBasis={basis?.revenue}
            unavailable={isUnavailable(revenue?.revenue.platformFeeRevenue)}
            tone="revenue"
            icon={<Percent size={16} />}
          />
          {/* E. Commission revenue */}
          <FinanceKpiCard
            label="Commission Revenue"
            value={formatMoney(revenue?.revenue.commissionRevenue)}
            sublabel="Ex-GST"
            dateBasis={basis?.revenue}
            unavailable={isUnavailable(revenue?.revenue.commissionRevenue)}
            tone="revenue"
            icon={<Percent size={16} />}
          />
          {/* F. Tax liabilities (never in revenue) */}
          <FinanceKpiCard
            label="Tax Liabilities (GST)"
            value={formatMoney(revenue?.liabilities?.gstTotal)}
            sublabel={revenue?.liabilities ? `TDS ${formatMoney(revenue.liabilities.tds)} · TCS ${formatMoney(revenue.liabilities.tcs)}` : undefined}
            dateBasis={basis?.revenue}
            unavailable={!revenue?.liabilities}
            tone="liability"
            icon={<Receipt size={16} />}
          />
          {/* G. Provider earnings (payable is NOT revenue) */}
          <FinanceKpiCard
            label="Provider Net Payable (owed)"
            value={formatMoney(provider?.netPayableOwed)}
            sublabel={provider ? `Paid ${formatMoney(provider.paid)} · Pending ${formatMoney(provider.pendingPayout)}` : undefined}
            dateBasis={data?.provider?.dateBasis?.earnings}
            unavailable={!provider}
            tone="provider"
            icon={<Users size={16} />}
            drillTo="/admin/finance/provider-earnings"
            drillLabel="Provider detail"
          />
          {/* H. Refunds */}
          <FinanceKpiCard
            label="Refunds (completed)"
            value={formatMoney(revenue?.refunds.completed?.amount)}
            sublabel={revenue?.refunds.pending ? `${formatCount(revenue.refunds.pending.count)} pending · ${formatMoney(revenue.refunds.pending.amount)}` : undefined}
            dateBasis={basis?.refunds}
            unavailable={isUnavailable(revenue?.refunds.completed?.amount)}
            tone="warning"
            icon={<Receipt size={16} />}
          />
          {/* I. Profit (self-labels when unsupported) */}
          <FinanceKpiCard
            label="Profit"
            value={revenue?.profit.fullyCalculated ? formatMoney(revenue.profit.value) : 'Not fully calculated'}
            sublabel={revenue?.profit.note}
            dateBasis={basis?.revenue}
            unavailable={!revenue?.profit.fullyCalculated}
            tone="revenue"
            icon={<TrendingUp size={16} />}
          />
        </div>

        {/* Category quick view */}
        {data?.categories?.topCategories && data.categories.topCategories.length > 0 && (
          <div className="bg-white border border-slate-100 rounded-2xl p-4 shadow-xs">
            <div className="flex items-center justify-between">
              <h3 className="text-[11px] font-black uppercase tracking-widest text-slate-400">Top Categories by Recognized Revenue</h3>
              <a href="/admin/analytics/revenue" className="text-[10px] font-black text-indigo-600 uppercase tracking-widest hover:translate-x-0.5 transition-transform">
                Category revenue →
              </a>
            </div>
            <div className="mt-3 space-y-2">
              {data.categories.topCategories.map((c) => (
                <div key={c.categoryName} className="flex items-center justify-between text-xs">
                  <span className="font-bold text-slate-700">{c.categoryName}</span>
                  <span className="font-black text-slate-900">{formatMoney(c.recognizedRevenue)}</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </FinanceGate>
    </div>
  );
}

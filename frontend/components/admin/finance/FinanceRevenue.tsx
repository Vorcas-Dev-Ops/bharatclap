"use client";

import React, { useState } from 'react';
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
  RevenueResponse,
} from '@/lib/finance';

// Revenue & Profit. Recognized BharatClap revenue = platform fee + commission,
// BOTH ex-GST. GST/TDS/TCS are listed separately as liabilities so they can
// never be read as revenue. Profit is only shown when an authoritative expense
// source exists; otherwise the card self-labels "Not fully calculated".
export default function FinanceRevenue() {
  const [filter, setFilter] = useState<FinanceDateFilter>(DEFAULT_DATE_FILTER);
  const { data, loading, errorStatus, errorMessage, refetch } = useFinanceData<RevenueResponse>(
    '/v1/admin/finance/revenue',
    toQueryParams(filter)
  );

  const monthly = data?.revenue.monthly || [];
  // Bar scale only (a ratio), not a displayed currency total — the per-month
  // recognized revenue and GST totals come from the backend as single values.
  const maxRevenue = monthly.reduce((m: number, r: any) => Math.max(m, Number(r.recognizedRevenue || 0)), 0);

  return (
    <div className="space-y-5 animate-in fade-in duration-300">
      <div>
        <h2 className="text-2xl font-black text-slate-900 tracking-tight">Revenue &amp; Profit</h2>
        <p className="text-[11px] font-bold text-slate-500 mt-0.5">
          Recognized platform-fee + commission revenue (ex-GST). GST/TDS/TCS are liabilities, reported apart from revenue.
        </p>
      </div>

      <FinanceDateFilterBar value={filter} onChange={setFilter} />

      <FinanceGate section="revenue" loading={loading} errorStatus={errorStatus} errorMessage={errorMessage} onRetry={refetch}>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <FinanceKpiCard
            label="Recognized Revenue"
            value={formatMoney(data?.revenue.recognizedRevenue)}
            dateBasis={data?.dateBasis.revenue}
            tone="revenue"
          />
          <FinanceKpiCard
            label="Platform Fee (ex-GST)"
            value={formatMoney(data?.revenue.platformFeeRevenue)}
            dateBasis={data?.dateBasis.revenue}
            tone="revenue"
          />
          <FinanceKpiCard
            label="Commission (ex-GST)"
            value={formatMoney(data?.revenue.commissionRevenue)}
            dateBasis={data?.dateBasis.revenue}
            tone="revenue"
          />
          <FinanceKpiCard
            label="Gross Service Value"
            value={formatMoney(data?.revenue.grossServiceValue)}
            sublabel={data ? `${formatCount(data.revenue.bookingCount)} bookings` : undefined}
            dateBasis={data?.dateBasis.revenue}
          />
          <FinanceKpiCard
            label="GST Collected (liability)"
            value={formatMoney(data?.liabilities?.gstTotal)}
            dateBasis={data?.dateBasis.revenue}
            tone="liability"
            unavailable={!data?.liabilities}
          />
          <FinanceKpiCard label="TDS (liability)" value={formatMoney(data?.liabilities?.tds)} dateBasis={data?.dateBasis.revenue} tone="liability" unavailable={!data?.liabilities} />
          <FinanceKpiCard label="TCS (liability)" value={formatMoney(data?.liabilities?.tcs)} dateBasis={data?.dateBasis.revenue} tone="liability" unavailable={!data?.liabilities} />
          <FinanceKpiCard
            label="Profit"
            value={data?.profit.fullyCalculated ? formatMoney(data.profit.value) : 'Not fully calculated'}
            sublabel={data?.profit.note}
            dateBasis={data?.dateBasis.revenue}
            tone="revenue"
            unavailable={!data?.profit.fullyCalculated}
          />
        </div>

        {/* Customer payable (cash owed by customers) shown apart from revenue. */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <FinanceKpiCard label="Customer Payable" value={formatMoney(data?.revenue.customerPayable)} dateBasis={data?.dateBasis.revenue} />
          <FinanceKpiCard
            label="Customer Collections"
            value={formatMoney(data?.collections.capturedCollections)}
            sublabel={data ? `${formatCount(data.collections.capturedCount)} captured` : undefined}
            dateBasis={data?.dateBasis.collections}
          />
        </div>

        {/* Monthly revenue series */}
        <div className="bg-white border border-slate-100 rounded-2xl p-4 shadow-xs space-y-3">
          <h3 className="text-[11px] font-black uppercase tracking-widest text-slate-400">Monthly Recognized Revenue</h3>
          {monthly.length === 0 ? (
            <p className="text-xs text-slate-400 font-bold py-4 text-center">No revenue recorded in this period.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="text-[10px] font-black uppercase tracking-wider text-slate-400 border-b border-slate-100">
                    <th className="py-2 pr-3">Month</th>
                    <th className="py-2 pr-3">Platform Fee</th>
                    <th className="py-2 pr-3">Commission</th>
                    <th className="py-2 pr-3">Revenue</th>
                    <th className="py-2 pr-3">GST</th>
                    <th className="py-2">TDS / TCS</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-50">
                  {monthly.map((r: any) => {
                    const pct = maxRevenue > 0 ? Math.round((Number(r.recognizedRevenue || 0) / maxRevenue) * 100) : 0;
                    return (
                      <tr key={r.month}>
                        <td className="py-2 pr-3 font-bold text-slate-700">
                          <div className="flex items-center gap-2">
                            <span className="w-16">{r.month}</span>
                            <span className="h-1.5 rounded-full bg-emerald-500" style={{ width: `${pct}%`, maxWidth: '120px' }} />
                          </div>
                        </td>
                        <td className="py-2 pr-3 text-slate-700">{formatMoney(r.platformFeeRevenue)}</td>
                        <td className="py-2 pr-3 text-slate-700">{formatMoney(r.commissionRevenue)}</td>
                        <td className="py-2 pr-3 font-black text-emerald-600">{formatMoney(r.recognizedRevenue)}</td>
                        <td className="py-2 pr-3 text-amber-600">{formatMoney(r.gstTotal)}</td>
                        <td className="py-2 text-slate-500">{formatMoney(r.tds)} / {formatMoney(r.tcs)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </FinanceGate>
    </div>
  );
}

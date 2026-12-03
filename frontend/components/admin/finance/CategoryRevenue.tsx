"use client";

import React, { useState } from 'react';
import { Download, AlertTriangle } from 'lucide-react';
import FinanceDateFilterBar from './FinanceDateFilterBar';
import FinanceGate from './FinanceGate';
import { useFinanceData } from './useFinanceData';
import {
  DEFAULT_DATE_FILTER,
  FinanceDateFilter,
  toQueryParams,
  formatMoney,
  formatCount,
  CategoriesResponse,
  downloadCsv,
} from '@/lib/finance';

// Service Category Revenue. Categories come from live catalog data resolved in
// the BFF; any booking subservice with no catalog mapping lands in an explicit
// "Unclassified" bucket and is never silently dropped or redistributed (gate 7).
export default function CategoryRevenue() {
  const [filter, setFilter] = useState<FinanceDateFilter>(DEFAULT_DATE_FILTER);
  const { data, loading, errorStatus, errorMessage, refetch } = useFinanceData<CategoriesResponse>(
    '/v1/admin/finance/categories',
    toQueryParams(filter)
  );

  const cats = data?.categories || [];
  const maxRev = cats.reduce((m, c) => Math.max(m, Number(c.recognizedRevenue || 0)), 0);

  const exportCsv = () => {
    if (cats.length === 0) return;
    downloadCsv(
      `category-revenue-${filter.preset}.csv`,
      ['Category', 'Bookings', 'Recognized Revenue', 'Platform Fee', 'Commission', 'GST', 'TDS', 'TCS', 'Gross', 'Provider Net'],
      cats.map((c) => [
        c.categoryName,
        String(c.bookingCount),
        c.recognizedRevenue,
        c.platformFeeRevenue,
        c.commissionRevenue,
        c.gstTotal,
        c.tds,
        c.tcs,
        c.grossServiceValue,
        c.providerNet,
      ])
    );
  };

  return (
    <div className="space-y-5 animate-in fade-in duration-300">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h2 className="text-2xl font-black text-slate-900 tracking-tight">Service Category Revenue</h2>
          <p className="text-[11px] font-bold text-slate-500 mt-0.5">
            Revenue allocated by live catalog category. Unmapped services appear under an explicit Unclassified bucket.
          </p>
        </div>
        <button type="button"
          onClick={exportCsv}
          disabled={cats.length === 0}
          className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-white border border-slate-200 text-slate-600 text-[11px] font-bold uppercase tracking-wider hover:bg-slate-50 disabled:opacity-40"
        >
          <Download size={13} /> Export CSV
        </button>
      </div>

      <FinanceDateFilterBar value={filter} onChange={setFilter} />

      <FinanceGate section="categories" loading={loading} errorStatus={errorStatus} errorMessage={errorMessage} onRetry={refetch}>
        {data && !data.catalogAvailable && (
          <div className="bg-amber-50 border border-amber-200 rounded-2xl p-3 flex items-center gap-2">
            <AlertTriangle size={16} className="text-amber-600 shrink-0" />
            <p className="text-[11px] font-bold text-amber-800">
              Catalog service unavailable — category names could not be resolved. Amounts still total correctly, but mapping is shown as Unclassified rather than guessed.
            </p>
          </div>
        )}

        {cats.length === 0 ? (
          <div className="bg-white border border-slate-200 rounded-2xl p-10 text-center shadow-sm">
            <p className="text-xs font-bold text-slate-500">No category revenue recorded for this period.</p>
          </div>
        ) : (
          <div className="bg-white border border-slate-100 rounded-2xl p-4 shadow-xs overflow-x-auto">
            <table className="w-full text-left text-xs whitespace-nowrap">
              <thead>
                <tr className="text-[10px] font-black uppercase tracking-wider text-slate-400 border-b border-slate-100">
                  <th className="py-2 pr-3">Category</th>
                  <th className="py-2 pr-3">Bookings</th>
                  <th className="py-2 pr-3">Revenue</th>
                  <th className="py-2 pr-3">Platform Fee</th>
                  <th className="py-2 pr-3">Commission</th>
                  <th className="py-2 pr-3">GST</th>
                  <th className="py-2 pr-3">TDS / TCS</th>
                  <th className="py-2">Provider Net</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {cats.map((c) => {
                  const pct = maxRev > 0 ? Math.round((Number(c.recognizedRevenue || 0) / maxRev) * 100) : 0;
                  const isUnclassified = !c.categoryId;
                  return (
                    <tr key={c.categoryName} className={isUnclassified ? 'bg-amber-50/40' : ''}>
                      <td className="py-2 pr-3">
                        <div className="flex items-center gap-2">
                          <span className={`font-bold ${isUnclassified ? 'text-amber-700' : 'text-slate-700'}`}>{c.categoryName}</span>
                          <span className="h-1.5 rounded-full bg-emerald-500" style={{ width: `${pct}%`, maxWidth: '80px' }} />
                        </div>
                      </td>
                      <td className="py-2 pr-3 text-slate-600">{formatCount(c.bookingCount)}</td>
                      <td className="py-2 pr-3 font-black text-emerald-600">{formatMoney(c.recognizedRevenue)}</td>
                      <td className="py-2 pr-3 text-slate-700">{formatMoney(c.platformFeeRevenue)}</td>
                      <td className="py-2 pr-3 text-slate-700">{formatMoney(c.commissionRevenue)}</td>
                      <td className="py-2 pr-3 text-amber-600">{formatMoney(c.gstTotal)}</td>
                      <td className="py-2 pr-3 text-slate-500">{formatMoney(c.tds)} / {formatMoney(c.tcs)}</td>
                      <td className="py-2 text-indigo-600">{formatMoney(c.providerNet)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {data && (
          <p className="text-[10px] font-bold text-slate-400">
            Date basis: {data.dateBasis}. Unclassified rows: {formatCount(data.unclassifiedCount)}.
          </p>
        )}
      </FinanceGate>
    </div>
  );
}

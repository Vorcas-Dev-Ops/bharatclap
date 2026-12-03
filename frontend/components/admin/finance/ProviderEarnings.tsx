"use client";

import React, { useState } from 'react';
import { Download } from 'lucide-react';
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
  ProviderEarningsResponse,
  downloadCsv,
} from '@/lib/finance';

// Provider Earnings. Provider NET PAYABLE is the provider's receivable — it is
// explicitly NOT BharatClap revenue and is never summed into a revenue total.
// "Paid" counts only confirmed completed payouts; initiated-not-completed stays
// in pending (acceptance gates 5 & 6 are enforced in provider-service SQL).
export default function ProviderEarnings() {
  const [filter, setFilter] = useState<FinanceDateFilter>(DEFAULT_DATE_FILTER);
  const { data, loading, errorStatus, errorMessage, refetch } = useFinanceData<ProviderEarningsResponse>(
    '/v1/admin/finance/provider-earnings',
    toQueryParams(filter)
  );

  const d = data?.data;
  const basis = data?.dateBasis as any;

  const exportCsv = () => {
    if (!d) return;
    const rows: Array<[string, string]> = [
      ['Gross Service Value', d.grossServiceValue],
      ['Commission (ex-GST)', d.commission],
      ['GST on Commission', d.gstOnCommission],
      ['TDS', d.tds],
      ['TCS', d.tcs],
      ['Refund Adjustment', d.refundAdjustment],
      ['Net Payable (owed)', d.netPayableOwed],
      ['Paid (completed payouts)', d.paid],
      ['Pending Payout', d.pendingPayout],
    ];
    // Totals come straight from the authorized backend response, not recomputed.
    downloadCsv(
      `provider-earnings-${filter.preset}.csv`,
      ['Lane', 'Amount (INR)'],
      rows.map(([k, v]) => [k, v])
    );
  };

  return (
    <div className="space-y-5 animate-in fade-in duration-300">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h2 className="text-2xl font-black text-slate-900 tracking-tight">Provider Earnings</h2>
          <p className="text-[11px] font-bold text-slate-500 mt-0.5">
            Provider receivables and payout status. Net payable is a provider liability, not platform revenue.
          </p>
        </div>
        <button type="button"
          onClick={exportCsv}
          disabled={!d}
          className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-white border border-slate-200 text-slate-600 text-[11px] font-bold uppercase tracking-wider hover:bg-slate-50 disabled:opacity-40"
        >
          <Download size={13} /> Export CSV
        </button>
      </div>

      <FinanceDateFilterBar value={filter} onChange={setFilter} />

      <FinanceGate section="provider_earnings" loading={loading} errorStatus={errorStatus} errorMessage={errorMessage} onRetry={refetch}>
        {!d ? (
          <div className="bg-white border border-slate-200 rounded-2xl p-10 text-center shadow-sm">
            <p className="text-xs font-bold text-slate-500">Provider earnings unavailable for this period.</p>
          </div>
        ) : (
          <>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <FinanceKpiCard label="Net Payable (owed)" value={formatMoney(d.netPayableOwed)} sublabel={`${formatCount(d.settlementCount)} settlements`} dateBasis={basis?.earnings} tone="provider" />
              <FinanceKpiCard label="Paid (completed payouts)" value={formatMoney(d.paid)} dateBasis={basis?.paid} tone="revenue" />
              <FinanceKpiCard label="Pending Payout" value={formatMoney(d.pendingPayout)} dateBasis={basis?.earnings} tone="warning" />
            </div>

            <div className="bg-white border border-slate-100 rounded-2xl p-4 shadow-xs">
              <h3 className="text-[11px] font-black uppercase tracking-widest text-slate-400 mb-2">Earning Lanes</h3>
              <table className="w-full text-left text-xs">
                <tbody className="divide-y divide-slate-50">
                  {[
                    ['Gross Service Value', formatMoney(d.grossServiceValue)],
                    ['Commission (ex-GST)', formatMoney(d.commission)],
                    ['GST on Commission (liability)', formatMoney(d.gstOnCommission)],
                    ['TDS (deducted)', formatMoney(d.tds)],
                    ['TCS (collected)', formatMoney(d.tcs)],
                    ['Refund Adjustment', formatMoney(d.refundAdjustment)],
                    ['Net Payable (owed to providers)', formatMoney(d.netPayableOwed)],
                    ['Paid (completed)', formatMoney(d.paid)],
                    ['Pending Payout', formatMoney(d.pendingPayout)],
                  ].map(([label, val]) => (
                    <tr key={label}>
                      <td className="py-2 font-bold text-slate-600">{label}</td>
                      <td className="py-2 text-right font-black text-slate-900">{val}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="bg-white border border-slate-100 rounded-2xl p-4 shadow-xs">
              <h3 className="text-[11px] font-black uppercase tracking-widest text-slate-400 mb-2">Payout Status</h3>
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
                {Object.entries(d.payoutStatus || {}).map(([k, v]) => (
                  <div key={k} className="p-3 rounded-xl bg-slate-50 border border-slate-100 text-center">
                    <p className="text-lg font-black text-slate-900">{formatCount(Number(v) || 0)}</p>
                    <p className="text-[10px] font-bold uppercase tracking-wider text-slate-400">{k}</p>
                  </div>
                ))}
              </div>
            </div>
          </>
        )}
      </FinanceGate>
    </div>
  );
}

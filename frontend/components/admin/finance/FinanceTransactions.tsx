"use client";

import React, { useState, useMemo } from 'react';
import { Download, ChevronLeft, ChevronRight } from 'lucide-react';
import FinanceDateFilterBar from './FinanceDateFilterBar';
import FinanceGate from './FinanceGate';
import { useFinanceData } from './useFinanceData';
import {
  DEFAULT_DATE_FILTER,
  FinanceDateFilter,
  toQueryParams,
  formatMoney,
  TransactionsResponse,
  downloadCsv,
} from '@/lib/finance';

// Finance Transactions. Booking rows come from booking-service; capture and
// refund state are merged in the BFF by booking id (never a cross-schema SQL
// join — Correction B). A `null` capture/refund means the owning service was
// unavailable, shown as "—" rather than a false "not captured / no refund".
export default function FinanceTransactions() {
  const [filter, setFilter] = useState<FinanceDateFilter>(DEFAULT_DATE_FILTER);
  const [page, setPage] = useState(1);
  const limit = 25;

  const params = useMemo(() => ({ ...toQueryParams(filter), page: String(page), limit: String(limit) }), [filter, page]);
  const { data, loading, errorStatus, errorMessage, refetch } = useFinanceData<TransactionsResponse>(
    '/v1/admin/finance/transactions',
    params
  );

  // Reset to page 1 whenever the period changes.
  const changeFilter = (next: FinanceDateFilter) => {
    setFilter(next);
    setPage(1);
  };

  const rows = data?.rows || [];
  const pagination = data?.pagination;

  const cell = (v: string | null | undefined) => (v === null || v === undefined ? '—' : formatMoney(v));

  const exportCsv = () => {
    if (rows.length === 0) return;
    downloadCsv(
      `finance-transactions-${filter.preset}-p${page}.csv`,
      ['Booking Ref', 'Applied On', 'Status', 'Gross', 'Platform Fee', 'Commission', 'GST', 'TDS', 'TCS', 'Provider Net', 'Customer Payable', 'Captured', 'Captured Amount', 'Refunded', 'Refund Amount'],
      rows.map((r: any) => [
        r.bookingRef || r.bookingId,
        r.appliedOn || '',
        r.bookingStatus || '',
        r.grossServiceValue,
        r.platformFeeRevenue,
        r.commissionRevenue,
        r.gstTotal,
        r.tds,
        r.tcs,
        r.providerNet,
        r.customerPayable,
        r.captured == null ? 'unavailable' : String(r.captured),
        r.capturedAmount ?? '',
        r.refunded == null ? 'unavailable' : String(r.refunded),
        r.refundedAmount ?? '',
      ])
    );
  };

  return (
    <div className="space-y-5 animate-in fade-in duration-300">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h2 className="text-2xl font-black text-slate-900 tracking-tight">Finance Transactions</h2>
          <p className="text-[11px] font-bold text-slate-500 mt-0.5">
            Per-booking financial snapshot with payment capture and refund state composed across services.
          </p>
        </div>
        <button type="button"
          onClick={exportCsv}
          disabled={rows.length === 0}
          className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-white border border-slate-200 text-slate-600 text-[11px] font-bold uppercase tracking-wider hover:bg-slate-50 disabled:opacity-40"
        >
          <Download size={13} /> Export CSV
        </button>
      </div>

      <FinanceDateFilterBar value={filter} onChange={changeFilter} />

      <FinanceGate section="transactions" loading={loading} errorStatus={errorStatus} errorMessage={errorMessage} onRetry={refetch}>
        {data && (!data.captureAvailable || !data.refundAvailable) && (
          <div className="bg-amber-50 border border-amber-200 rounded-2xl p-3">
            <p className="text-[11px] font-bold text-amber-800">
              {!data.captureAvailable && !data.refundAvailable
                ? 'Payment and refund services unavailable — capture/refund columns shown as — (unavailable), not "no payment".'
                : !data.captureAvailable
                ? 'Payment service unavailable — capture columns shown as —.'
                : 'Refund service unavailable — refund columns shown as —.'}
            </p>
          </div>
        )}

        <div className="bg-white border border-slate-100 rounded-2xl p-4 shadow-xs overflow-x-auto">
          <table className="w-full text-left text-xs whitespace-nowrap">
            <thead>
              <tr className="text-[10px] font-black uppercase tracking-wider text-slate-400 border-b border-slate-100">
                <th className="py-2 pr-3">Booking</th>
                <th className="py-2 pr-3">Applied</th>
                <th className="py-2 pr-3">Status</th>
                <th className="py-2 pr-3">Gross</th>
                <th className="py-2 pr-3">Fee</th>
                <th className="py-2 pr-3">Commission</th>
                <th className="py-2 pr-3">GST</th>
                <th className="py-2 pr-3">Provider Net</th>
                <th className="py-2 pr-3">Payable</th>
                <th className="py-2 pr-3">Captured</th>
                <th className="py-2">Refunded</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-50">
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={11} className="py-8 text-center text-slate-400 font-bold">No transactions in this period.</td>
                </tr>
              ) : (
                rows.map((r: any) => {
                  const gst = formatMoney(r.gstTotal);
                  return (
                    <tr key={r.bookingId} className="hover:bg-slate-50/60">
                      <td className="py-2 pr-3 font-mono font-bold text-indigo-600">{r.bookingRef || r.bookingId}</td>
                      <td className="py-2 pr-3 text-slate-500">{r.appliedOn || '—'}</td>
                      <td className="py-2 pr-3">
                        <span className="px-2 py-0.5 rounded text-[9px] font-black uppercase tracking-wider bg-slate-100 text-slate-600">{r.bookingStatus}</span>
                      </td>
                      <td className="py-2 pr-3 text-slate-700">{cell(r.grossServiceValue)}</td>
                      <td className="py-2 pr-3 text-slate-700">{cell(r.platformFeeRevenue)}</td>
                      <td className="py-2 pr-3 text-slate-700">{cell(r.commissionRevenue)}</td>
                      <td className="py-2 pr-3 text-amber-600">{gst}</td>
                      <td className="py-2 pr-3 text-indigo-600">{cell(r.providerNet)}</td>
                      <td className="py-2 pr-3 text-slate-700">{cell(r.customerPayable)}</td>
                      <td className="py-2 pr-3">
                        <CaptureBadge captured={r.captured} amount={r.capturedAmount} />
                      </td>
                      <td className="py-2">
                        <RefundBadge refunded={r.refunded} amount={r.refundedAmount} pending={r.refundPending} />
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {pagination && pagination.pages > 1 && (
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold text-slate-500">
              Page {pagination.page} of {pagination.pages} · {pagination.total} records
            </span>
            <div className="flex items-center gap-2">
              <button type="button"
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                disabled={page <= 1}
                className="p-2 rounded-lg border border-slate-200 text-slate-600 disabled:opacity-40 hover:bg-slate-50"
              >
                <ChevronLeft size={14} />
              </button>
              <button type="button"
                onClick={() => setPage((p) => Math.min(pagination.pages, p + 1))}
                disabled={page >= pagination.pages}
                className="p-2 rounded-lg border border-slate-200 text-slate-600 disabled:opacity-40 hover:bg-slate-50"
              >
                <ChevronRight size={14} />
              </button>
            </div>
          </div>
        )}
      </FinanceGate>
    </div>
  );
}

function CaptureBadge({ captured, amount }: { captured: boolean | null; amount: string | null }) {
  if (captured === null) return <span className="text-slate-400">—</span>;
  return (
    <span className={`px-2 py-0.5 rounded text-[9px] font-black uppercase tracking-wider ${captured ? 'bg-emerald-100 text-emerald-700' : 'bg-gray-100 text-gray-500'}`}>
      {captured ? `Captured ${amount ? formatMoney(amount) : ''}` : 'Not captured'}
    </span>
  );
}

function RefundBadge({ refunded, amount, pending }: { refunded: boolean | null; amount: string | null; pending: boolean | null }) {
  if (refunded === null) return <span className="text-slate-400">—</span>;
  if (refunded) return <span className="px-2 py-0.5 rounded text-[9px] font-black uppercase tracking-wider bg-rose-100 text-rose-700">Refunded {amount ? formatMoney(amount) : ''}</span>;
  if (pending) return <span className="px-2 py-0.5 rounded text-[9px] font-black uppercase tracking-wider bg-amber-100 text-amber-700">Refund pending</span>;
  return <span className="text-slate-400 text-[10px] font-bold">None</span>;
}

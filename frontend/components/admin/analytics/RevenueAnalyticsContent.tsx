"use client";

import React, { useState } from 'react';
import { ChevronRight, AlertTriangle } from 'lucide-react';
import { AreaChart, Area, XAxis, YAxis, CartesianGrid, Tooltip as RechartsTooltip, ResponsiveContainer, BarChart, Bar, PieChart as RechartsPieChart, Pie, Cell, Legend } from 'recharts';
import Link from 'next/link';
import { useFinanceData } from '../finance/useFinanceData';
import FinanceDateFilterBar from '../finance/FinanceDateFilterBar';
import FinanceGate from '../finance/FinanceGate';
import {
  DEFAULT_DATE_FILTER,
  FinanceDateFilter,
  toQueryParams,
  formatMoney,
  formatCount,
  RevenueResponse,
  CategoriesResponse,
  ProviderEarningsResponse,
} from '@/lib/finance';

// Real data only: everything here comes from the admin finance BFF
// (/api/v1/admin/finance/*, same sources as the Finance & Revenue section)
// and the live booking charts endpoint. Nothing is mocked — a source that is
// down renders as "unavailable", never as zero.
interface DailyChartResponse {
  months: string[];
  currentData: number[];
  previousData: number[];
  totalRevenue: number;
  growthPct: number;
}

const COLORS = ['#3b82f6', '#10b981', '#f59e0b', '#8b5cf6', '#06b6d4', '#64748b'];

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// revenue.monthly rows carry `month` as 'YYYY-MM' (to_char in booking-service).
function monthLabel(m: string): string {
  const match = /^(\d{4})-(\d{2})/.exec(String(m || ''));
  if (!match) return String(m || '');
  return `${MONTHS_SHORT[Number(match[2]) - 1]} ${match[1].slice(2)}`;
}

function KpiCard({ label, value, sub, unavailable }: { label: string; value: string; sub?: string; unavailable?: boolean }) {
  return (
    <div className="bg-white p-4 rounded-xl shadow-sm border border-slate-100">
      <p className="text-[10px] font-black uppercase tracking-wider text-slate-400 mb-1">{label}</p>
      {unavailable ? (
        <p className="text-sm font-black text-slate-400">Unavailable</p>
      ) : (
        <p className="text-lg font-black text-slate-800">{value}</p>
      )}
      {sub && <p className="text-[10px] font-bold text-slate-400 mt-0.5">{sub}</p>}
    </div>
  );
}

export default function RevenueAnalyticsContent() {
  const [activeTab, setActiveTab] = useState('Payment Analytics');
  const [filter, setFilter] = useState<FinanceDateFilter>(DEFAULT_DATE_FILTER);
  const params = toQueryParams(filter);

  const revenue = useFinanceData<RevenueResponse>('/v1/admin/finance/revenue', params);
  const categories = useFinanceData<CategoriesResponse>('/v1/admin/finance/categories', params);
  const earnings = useFinanceData<ProviderEarningsResponse>('/v1/admin/finance/provider-earnings', params);
  // Fixed 14-day window served by the booking charts endpoint (not range-filterable).
  const daily = useFinanceData<DailyChartResponse>('/v1/admin/charts/revenue-chart', { grouping: 'daily' });

  const rev = revenue.data?.revenue;
  const monthlySeries = (rev?.monthly || []).map((m: any) => ({
    name: monthLabel(m.month),
    revenue: Number(m.recognizedRevenue || 0),
  }));
  const dailySeries = (daily.data?.months || []).map((name, i) => ({
    name,
    revenue: Number(daily.data?.currentData?.[i] ?? 0),
  }));
  const cats = categories.data?.categories || [];
  const categorySlices = cats.slice(0, 6).map((c) => ({
    name: c.categoryName,
    value: Number(c.recognizedRevenue || 0),
  }));
  const sliceTotal = categorySlices.reduce((s, c) => s + c.value, 0);

  const loading = revenue.loading || categories.loading || earnings.loading || daily.loading;
  const errorStatus = revenue.errorStatus ?? categories.errorStatus ?? earnings.errorStatus ?? daily.errorStatus;
  const errorMessage = revenue.errorMessage || categories.errorMessage || earnings.errorMessage || daily.errorMessage;
  const onRetry = () => { revenue.refetch(); categories.refetch(); earnings.refetch(); daily.refetch(); };

  return (
    <div className="p-6 max-w-[1600px] mx-auto bg-[#FAFAFA] min-h-screen space-y-6">
      {/* Page Header */}
      <div>
        <h1 className="text-[22px] font-bold text-slate-800 mb-1">Revenue Analytics</h1>
        <div className="flex items-center text-sm text-slate-500">
          <Link href="/admin/dashboard" className="hover:text-blue-600">Finance</Link>
          <ChevronRight size={14} className="mx-1" />
          <span className="text-slate-700 font-medium">Revenue Analytics</span>
        </div>
      </div>

      {/* Tabs */}
      <div className="flex gap-6 border-b border-slate-200">
        {['Payment Analytics', 'Payout Analytics', 'Refund Analytics'].map((tab) => (
          <button type="button"
            key={tab}
            onClick={() => setActiveTab(tab)}
            className={`pb-3 text-sm font-bold transition-colors ${
              activeTab === tab
                ? 'text-blue-600 border-b-2 border-blue-600'
                : 'text-slate-500 hover:text-slate-800'
            }`}
          >
            {tab}
          </button>
        ))}
      </div>

      <FinanceDateFilterBar value={filter} onChange={setFilter} />

      <FinanceGate section="revenue" loading={loading} errorStatus={errorStatus} errorMessage={errorMessage} onRetry={onRetry}>
        {activeTab === 'Payment Analytics' && (
          <div className="space-y-6">
            {/* KPI strip — recognized revenue per the finance BFF definition
                (platform fee + commission, ex-GST), never gross payable. */}
            <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
              <KpiCard label="Recognized Revenue" value={formatMoney(rev?.recognizedRevenue)} unavailable={rev?.recognizedRevenue == null} />
              <KpiCard label="Platform Fee Rev" value={formatMoney(rev?.platformFeeRevenue)} unavailable={rev?.platformFeeRevenue == null} />
              <KpiCard label="Commission Rev" value={formatMoney(rev?.commissionRevenue)} unavailable={rev?.commissionRevenue == null} />
              <KpiCard label="Captured Collections" value={formatMoney(revenue.data?.collections?.capturedCollections)} unavailable={revenue.data?.collections?.capturedCollections == null} sub={`${formatCount(revenue.data?.collections?.capturedCount)} captures`} />
              <KpiCard label="Bookings" value={formatCount(rev?.bookingCount ?? null)} unavailable={rev?.bookingCount == null} />
            </div>

            {/* Charts Row */}
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 pt-4">
              {/* Revenue by Day */}
              <div className="bg-white p-6 rounded-xl shadow-sm border border-slate-100">
                <h3 className="text-sm font-bold text-slate-800 mb-1">Revenue by Day</h3>
                <p className="text-[10px] font-bold text-slate-400 mb-4">Gross on completed bookings · last 14 days (fixed window)</p>
                <div className="h-[300px]">
                  {dailySeries.length === 0 ? (
                    <div className="h-full flex items-center justify-center text-xs font-bold text-slate-400">No revenue recorded in the last 14 days.</div>
                  ) : (
                    <ResponsiveContainer width="100%" height="100%">
                      <AreaChart data={dailySeries} margin={{ top: 10, right: 10, left: -20, bottom: 0 }}>
                        <XAxis dataKey="name" axisLine={false} tickLine={false} tick={{ fill: '#94a3b8', fontSize: 10 }} />
                        <YAxis axisLine={false} tickLine={false} tick={{ fill: '#94a3b8', fontSize: 10 }} tickFormatter={(value) => `₹${Number(value).toLocaleString('en-IN')}`} />
                        <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#f1f5f9" />
                        <RechartsTooltip formatter={(value: any) => [value !== undefined ? `₹${Number(value).toLocaleString('en-IN')}` : '', 'Revenue']} />
                        <Area type="monotone" dataKey="revenue" stroke="#3b82f6" strokeWidth={2} fillOpacity={0} />
                      </AreaChart>
                    </ResponsiveContainer>
                  )}
                </div>
              </div>

              {/* Revenue by Month (filter range, recognized revenue) */}
              <div className="bg-white p-6 rounded-xl shadow-sm border border-slate-100">
                <h3 className="text-sm font-bold text-slate-800 mb-1">Revenue by Month</h3>
                <p className="text-[10px] font-bold text-slate-400 mb-4">Recognized revenue (ex-GST) for the selected period</p>
                <div className="h-[300px]">
                  {monthlySeries.length === 0 ? (
                    <div className="h-full flex items-center justify-center text-xs font-bold text-slate-400">No revenue recorded for this period.</div>
                  ) : (
                    <ResponsiveContainer width="100%" height="100%">
                      <BarChart data={monthlySeries} margin={{ top: 10, right: 10, left: -20, bottom: 0 }}>
                        <XAxis dataKey="name" axisLine={false} tickLine={false} tick={{ fill: '#94a3b8', fontSize: 10 }} />
                        <YAxis axisLine={false} tickLine={false} tick={{ fill: '#94a3b8', fontSize: 10 }} tickFormatter={(value) => `₹${Number(value).toLocaleString('en-IN')}`} />
                        <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#f1f5f9" />
                        <RechartsTooltip formatter={(value: any) => [value !== undefined ? `₹${Number(value).toLocaleString('en-IN')}` : '', 'Revenue']} cursor={{ fill: '#f8fafc' }} />
                        <Bar dataKey="revenue" fill="#bfdbfe" radius={[4, 4, 0, 0]} activeBar={{ fill: '#3b82f6' }} barSize={30} />
                      </BarChart>
                    </ResponsiveContainer>
                  )}
                </div>
              </div>

              {/* Revenue by Service Category */}
              <div className="bg-white p-6 rounded-xl shadow-sm border border-slate-100">
                <h3 className="text-sm font-bold text-slate-800 mb-1">Revenue by Service Category</h3>
                <p className="text-[10px] font-bold text-slate-400 mb-4">Recognized revenue share · live catalog mapping</p>
                {categories.data && !categories.data.catalogAvailable && (
                  <div className="bg-amber-50 border border-amber-200 rounded-xl p-2 flex items-center gap-2 mb-3">
                    <AlertTriangle size={14} className="text-amber-600 shrink-0" />
                    <p className="text-[10px] font-bold text-amber-800">Catalog unavailable — categories shown as Unclassified rather than guessed.</p>
                  </div>
                )}
                <div className="h-[300px]">
                  {categorySlices.length === 0 || sliceTotal === 0 ? (
                    <div className="h-full flex items-center justify-center text-xs font-bold text-slate-400">No category revenue for this period.</div>
                  ) : (
                    <div className="flex flex-col items-center h-full">
                      <div className="relative w-full h-[220px]">
                        <ResponsiveContainer width="100%" height="100%">
                          <RechartsPieChart>
                            <Pie
                              data={categorySlices}
                              dataKey="value"
                              nameKey="name"
                              cx="50%"
                              cy="50%"
                              innerRadius={55}
                              outerRadius={85}
                              paddingAngle={2}
                              strokeWidth={0}
                            >
                              {categorySlices.map((_, index) => (
                                <Cell key={`cell-${index}`} fill={COLORS[index % COLORS.length]} />
                              ))}
                            </Pie>
                            <RechartsTooltip formatter={(value: any) => `₹${Number(value).toLocaleString('en-IN')}`} />
                            <Legend iconType="circle" wrapperStyle={{ fontSize: '10px' }} />
                          </RechartsPieChart>
                        </ResponsiveContainer>
                        <div className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none">
                          <p className="text-[10px] font-bold text-slate-500">Total</p>
                          <p className="text-sm font-black text-slate-800">{formatMoney(rev?.recognizedRevenue)}</p>
                        </div>
                      </div>
                      {/* Share list with real percentages */}
                      <div className="w-full mt-2 space-y-1.5">
                        {categorySlices.slice(0, 4).map((c, i) => (
                          <div key={c.name} className="flex items-center justify-between text-xs">
                            <div className="flex items-center gap-2">
                              <span className="w-2 h-2 rounded-full" style={{ background: COLORS[i % COLORS.length] }} />
                              <span className="font-bold text-slate-600">{c.name}</span>
                            </div>
                            <span className="font-black text-slate-800">{Math.round((c.value / sliceTotal) * 100)}%</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

        {activeTab === 'Payout Analytics' && (
          <div className="space-y-6">
            {!earnings.data || !earnings.data.data ? (
              <div className="bg-white border border-slate-200 rounded-2xl p-10 text-center shadow-sm">
                <p className="text-xs font-bold text-slate-500">Provider earnings source unavailable for this period — no figures are shown rather than guessed.</p>
              </div>
            ) : (
              <>
                <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
                  <KpiCard label="Settlements" value={formatCount(earnings.data.data.settlementCount)} />
                  <KpiCard label="Net Payable Owed" value={formatMoney(earnings.data.data.netPayableOwed)} />
                  <KpiCard label="Paid Out" value={formatMoney(earnings.data.data.paid)} />
                  <KpiCard label="Pending Payout" value={formatMoney(earnings.data.data.pendingPayout)} />
                </div>
                <div className="bg-white p-6 rounded-xl shadow-sm border border-slate-100">
                  <h3 className="text-sm font-bold text-slate-800 mb-4">Payout Status Mix</h3>
                  {Object.keys(earnings.data.data.payoutStatus || {}).length === 0 ? (
                    <p className="text-xs font-bold text-slate-400">No payouts recorded for this period.</p>
                  ) : (
                    <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
                      {Object.entries(earnings.data.data.payoutStatus).map(([status, count]) => (
                        <div key={status} className="border border-slate-100 rounded-lg p-3">
                          <p className="text-[10px] font-black uppercase tracking-wider text-slate-400">{status.replace(/_/g, ' ')}</p>
                          <p className="text-lg font-black text-slate-800">{formatCount(Number(count) || 0)}</p>
                        </div>
                      ))}
                    </div>
                  )}
                  <p className="text-[10px] font-bold text-slate-400 mt-4">
                    Date basis: settlement eligibility / payout completion as reported by provider-service. Commission, GST, TDS/TCS and refund adjustments are separated upstream — never folded into payouts here.
                  </p>
                </div>
              </>
            )}
          </div>
        )}

        {activeTab === 'Refund Analytics' && (
          <div className="space-y-6">
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
              <KpiCard label="Refunded (completed)" value={formatMoney(revenue.data?.refunds?.completed?.amount)} unavailable={!revenue.data?.refunds?.completed} sub={`${formatCount(revenue.data?.refunds?.completed?.count ?? null)} refunds`} />
              <KpiCard label="Refund Pending" value={formatMoney(revenue.data?.refunds?.pending?.amount)} unavailable={!revenue.data?.refunds?.pending} sub={`${formatCount(revenue.data?.refunds?.pending?.count ?? null)} requests`} />
              <KpiCard label="Captured Collections" value={formatMoney(revenue.data?.collections?.capturedCollections)} unavailable={revenue.data?.collections?.capturedCollections == null} />
              <KpiCard label="Net Collected" value={formatMoney(revenue.data?.collections?.netCollected)} unavailable={revenue.data?.collections?.netCollected == null} sub="captured − refunded" />
            </div>
            <div className="bg-white p-6 rounded-xl shadow-sm border border-slate-100">
              <h3 className="text-sm font-bold text-slate-800 mb-2">Refund Basis</h3>
              {revenue.data && !revenue.data.sources.refunds ? (
                <p className="text-xs font-bold text-amber-700">Refund-service source unavailable — figures above are marked unavailable rather than zeroed.</p>
              ) : (
                <p className="text-xs text-slate-500">
                  Completed refunds are counted on refund-completion timestamp; pending refunds remain in request state until the refund-service confirms completion. Net collected = captured collections − completed refunds.
                </p>
              )}
            </div>
          </div>
        )}

        {revenue.data && (
          <p className="text-[10px] font-bold text-slate-400">
            Date basis — revenue: {revenue.data.dateBasis.revenue}; collections: {revenue.data.dateBasis.collections}; refunds: {revenue.data.dateBasis.refunds}.
            GST / TDS / TCS are liabilities and are never included in revenue figures.
          </p>
        )}
      </FinanceGate>
    </div>
  );
}

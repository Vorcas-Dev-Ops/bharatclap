"use client";

import React, { useState } from 'react';
import { Download, AlertTriangle, RefreshCw, Lock } from 'lucide-react';
import { AreaChart, Area, XAxis, YAxis, CartesianGrid, Tooltip as RechartsTooltip, ResponsiveContainer, BarChart, Bar } from 'recharts';
import { useFinanceData } from '@/components/admin/finance/useFinanceData';
import { formatMoney, formatCount, downloadCsv } from '@/lib/finance';
import ServiceIconsLoader from '@/components/common/ServiceIconsLoader';

// Reports & Exports console over REAL data: every figure comes from
// GET /api/v1/admin/reports (admin BFF → booking-service SQL aggregates over
// booking.bookings + booking.booking_financial_snapshots + refund-service).
// Reports without a live data source (attendance, availability, dispatch, SLA,
// leads, coupons, city splits) are NOT offered — we export what exists rather
// than fabricate the rest. Only CSV is offered because it is generated from
// the exact rows rendered here; there is no real Excel/PDF generator.

interface ReportsData {
  period: { startDate: string; endDate: string; granularity: string };
  revenue: {
    total: number;
    recognizedRevenue: number;
    platformFee: number;
    commission: number;
    providerEarnings: number;
    trend: Array<{ name: string; revenue: number }>;
    byCategory: Array<{ name: string; value: number; bookings: number }>;
    gst: { platformFeeGst: number; commissionGst: number; serviceGst: number; tds: number; tcs: number };
  };
  booking: {
    total: number;
    completed: number;
    completedPct: number;
    cancelledPct: number;
    pendingPct: number;
    trend: Array<{ name: string; bookings: number }>;
    byCategory: Array<{ name: string; value: number }>;
    peakHours: Array<{ hour: string; bookings: number }>;
  };
  provider: {
    topEarning: { name: string; amount: number };
    mostBooked: { name: string; bookings: number };
    highestRated: { name: string; rating: number };
    inactiveCount: number;
  };
  customer: { total: number; repeat: number; topSpender: { name: string; amount: number } };
  refund: {
    completed: { count: number; amount: string | number } | null;
    pending: { count: number; amount: string | number } | null;
  } | null;
  commission: {
    total: number;
    platformFeeTotal: number;
    byCategory: Array<{ name: string; value: number; platformFee: number; gst: number }>;
  };
}

const DATE_RANGES = ['Last 7 Days', 'Last 30 Days', 'Last 90 Days', 'This Month', 'Previous Month', 'Custom'] as const;

function SectionCard({ title, subtitle, onExport, exportDisabled, children }: {
  title: string; subtitle?: string; onExport?: () => void; exportDisabled?: boolean; children: React.ReactNode;
}) {
  return (
    <div className="bg-white rounded-2xl border border-slate-100 shadow-sm p-5">
      <div className="flex items-start justify-between gap-3 mb-4">
        <div>
          <h3 className="text-sm font-bold text-slate-800">{title}</h3>
          {subtitle && <p className="text-[10px] font-bold text-slate-400 mt-0.5">{subtitle}</p>}
        </div>
        {onExport && (
          <button type="button"
            onClick={onExport}
            disabled={exportDisabled}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-50 border border-slate-200 text-slate-600 text-[10px] font-bold uppercase tracking-wider hover:bg-slate-100 disabled:opacity-40"
          >
            <Download size={12} /> CSV
          </button>
        )}
      </div>
      {children}
    </div>
  );
}

function Kpi({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="bg-white p-4 rounded-xl shadow-sm border border-slate-100">
      <p className="text-[10px] font-black uppercase tracking-wider text-slate-400 mb-1">{label}</p>
      <p className="text-lg font-black text-slate-800">{value}</p>
      {sub && <p className="text-[10px] font-bold text-slate-400 mt-0.5">{sub}</p>}
    </div>
  );
}

export default function ReportsExportsPage() {
  const [dateRange, setDateRange] = useState<(typeof DATE_RANGES)[number]>('Last 30 Days');
  const [customStart, setCustomStart] = useState('');
  const [customEnd, setCustomEnd] = useState('');

  const params: Record<string, string> = { dateRange };
  if (dateRange === 'Custom') {
    if (customStart) params.startDate = customStart;
    if (customEnd) params.endDate = customEnd;
  }
  const customIncomplete = dateRange === 'Custom' && (!customStart || !customEnd);

  const { data, loading, errorStatus, errorMessage, refetch } = useFinanceData<ReportsData>(
    '/v1/admin/reports',
    params,
    !customIncomplete
  );

  const exportStamp = new Date().toISOString().slice(0, 10);

  if (errorStatus === 401 || errorStatus === 403) {
    return (
      <div className="bg-white border border-slate-200 rounded-2xl p-10 text-center shadow-sm">
        <Lock size={30} className="mx-auto text-slate-300 mb-3" />
        <h3 className="text-sm font-black text-slate-700 uppercase tracking-wider">Access restricted</h3>
        <p className="text-xs text-slate-500 mt-1">{errorMessage || 'Your admin role does not grant report export access.'}</p>
      </div>
    );
  }

  return (
    <div className="space-y-6 pb-12">
      <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-4">
        <div>
          <h1 className="text-2xl font-black text-gray-900 tracking-tight">Reports &amp; Exports Console</h1>
          <p className="text-xs text-gray-500 font-medium">
            Live operational &amp; financial data. Exports contain exactly the rows shown on this page.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={dateRange}
            onChange={(e) => setDateRange(e.target.value as (typeof DATE_RANGES)[number])}
            className="px-3 py-1.5 text-xs font-bold rounded-xl border border-slate-200 bg-white text-slate-700"
          >
            {DATE_RANGES.map((r) => <option key={r} value={r}>{r}</option>)}
          </select>
          {dateRange === 'Custom' && (
            <>
              <input type="date" value={customStart} onChange={(e) => setCustomStart(e.target.value)}
                className="px-2 py-1.5 text-xs font-bold rounded-xl border border-slate-200" />
              <input type="date" value={customEnd} onChange={(e) => setCustomEnd(e.target.value)}
                className="px-2 py-1.5 text-xs font-bold rounded-xl border border-slate-200" />
            </>
          )}
          <button type="button" onClick={refetch} disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold rounded-xl border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 disabled:opacity-50">
            <RefreshCw size={13} className={loading ? 'animate-spin' : ''} /> Refresh
          </button>
        </div>
      </div>

      {customIncomplete ? (
        <div className="bg-white border border-slate-200 rounded-2xl p-10 text-center shadow-sm">
          <p className="text-xs font-bold text-slate-500">Select both a start and an end date to load the report.</p>
        </div>
      ) : loading && !data ? (
        <div className="bg-white border border-slate-200 rounded-2xl p-12 text-center shadow-sm">
          <ServiceIconsLoader size={48} className="mx-auto mb-3" />
          <p className="text-xs font-bold text-slate-500">Loading report data…</p>
        </div>
      ) : errorStatus ? (
        <div className="bg-white border border-amber-200 rounded-2xl p-10 text-center shadow-sm">
          <AlertTriangle size={28} className="mx-auto text-amber-500 mb-3" />
          <h3 className="text-sm font-black text-slate-700 uppercase tracking-wider">
            {errorStatus === 503 ? 'Report source unavailable' : 'Could not load reports'}
          </h3>
          <p className="text-xs text-slate-500 mt-1 max-w-md mx-auto">
            {errorMessage || 'The reporting source could not be reached. No figures are shown rather than guessed.'}
          </p>
          <button type="button" onClick={refetch} className="mt-4 px-4 py-2 rounded-lg bg-slate-100 text-slate-700 text-xs font-bold hover:bg-slate-200">Retry</button>
        </div>
      ) : !data ? (
        <div className="bg-white border border-slate-200 rounded-2xl p-10 text-center shadow-sm">
          <p className="text-xs font-bold text-slate-500">No report data for this period.</p>
        </div>
      ) : (
        <>
          {/* ── Revenue ── */}
          <SectionCard
            title="Revenue Report"
            subtitle={`Gross collected on completed bookings: ${formatMoney(data.revenue.total)} · recognized revenue (platform fee + commission, ex-GST): ${formatMoney(data.revenue.recognizedRevenue)}`}
            onExport={() => downloadCsv(
              `revenue-report-${exportStamp}.csv`,
              ['Date', 'Revenue (completed payable)'],
              data.revenue.trend.map((t) => [t.name, String(Math.round(t.revenue))])
            )}
            exportDisabled={data.revenue.trend.length === 0}
          >
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-4">
              <Kpi label="Gross Completed" value={formatMoney(data.revenue.total)} />
              <Kpi label="Recognized Revenue" value={formatMoney(data.revenue.recognizedRevenue)} />
              <Kpi label="Provider Net Payable" value={formatMoney(data.revenue.providerEarnings)} sub="from applied snapshots" />
              <Kpi label="Commission Earned" value={formatMoney(data.revenue.commission)} sub={`Platform fee: ${formatMoney(data.revenue.platformFee)}`} />
            </div>
            <div className="h-[240px]">
              {data.revenue.trend.length === 0 ? (
                <div className="h-full flex items-center justify-center text-xs font-bold text-slate-400">No revenue recorded in this period.</div>
              ) : (
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={data.revenue.trend} margin={{ top: 5, right: 10, left: -15, bottom: 0 }}>
                    <XAxis dataKey="name" axisLine={false} tickLine={false} tick={{ fill: '#94a3b8', fontSize: 10 }} />
                    <YAxis axisLine={false} tickLine={false} tick={{ fill: '#94a3b8', fontSize: 10 }} tickFormatter={(v) => `₹${Number(v).toLocaleString('en-IN')}`} />
                    <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#f1f5f9" />
                    <RechartsTooltip formatter={(v: any) => [`₹${Number(v ?? 0).toLocaleString('en-IN')}`, 'Revenue']} />
                    <Area type="monotone" dataKey="revenue" stroke="#3b82f6" strokeWidth={2} fill="#dbeafe" fillOpacity={0.35} />
                  </AreaChart>
                </ResponsiveContainer>
              )}
            </div>
          </SectionCard>

          {/* ── Bookings ── */}
          <SectionCard
            title="Booking Report"
            subtitle={`${formatCount(data.booking.total)} bookings · ${data.booking.completedPct.toFixed(1)}% completed · ${data.booking.cancelledPct.toFixed(1)}% cancelled · ${data.booking.pendingPct.toFixed(1)}% in-flight`}
            onExport={() => downloadCsv(
              `booking-report-${exportStamp}.csv`,
              ['Date', 'Bookings'],
              data.booking.trend.map((t) => [t.name, String(t.bookings)])
            )}
            exportDisabled={data.booking.trend.length === 0}
          >
            <div className="h-[240px]">
              {data.booking.trend.length === 0 ? (
                <div className="h-full flex items-center justify-center text-xs font-bold text-slate-400">No bookings recorded in this period.</div>
              ) : (
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={data.booking.trend} margin={{ top: 5, right: 10, left: -20, bottom: 0 }}>
                    <XAxis dataKey="name" axisLine={false} tickLine={false} tick={{ fill: '#94a3b8', fontSize: 10 }} />
                    <YAxis axisLine={false} tickLine={false} tick={{ fill: '#94a3b8', fontSize: 10 }} allowDecimals={false} />
                    <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#f1f5f9" />
                    <RechartsTooltip />
                    <Bar dataKey="bookings" fill="#bfdbfe" radius={[4, 4, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              )}
            </div>
          </SectionCard>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            {/* ── Category performance (real completed revenue + counts) ── */}
            <SectionCard
              title="Category Performance"
              subtitle="Completed revenue per service category"
              onExport={() => downloadCsv(
                `category-performance-${exportStamp}.csv`,
                ['Category', 'Completed Revenue', 'Completed Bookings'],
                data.revenue.byCategory.map((c) => [c.name, String(Math.round(c.value)), String(c.bookings)])
              )}
              exportDisabled={data.revenue.byCategory.length === 0}
            >
              {data.revenue.byCategory.length === 0 ? (
                <p className="text-xs font-bold text-slate-400 py-6 text-center">No completed bookings in this period.</p>
              ) : (
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="text-[10px] font-black uppercase tracking-wider text-slate-400 border-b border-slate-100">
                      <th className="py-2">Category</th><th className="py-2">Revenue</th><th className="py-2">Bookings</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-50">
                    {data.revenue.byCategory.map((c) => (
                      <tr key={c.name}>
                        <td className="py-2 font-bold text-slate-700">{c.name}</td>
                        <td className="py-2 text-emerald-600 font-black">{formatMoney(c.value)}</td>
                        <td className="py-2 text-slate-600">{formatCount(c.bookings)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </SectionCard>

            {/* ── Commission & GST (real snapshot lanes) ── */}
            <SectionCard
              title="Commission & GST Report"
              subtitle="Lanes from applied financial snapshots — never a percentage estimate"
              onExport={() => downloadCsv(
                `commission-gst-${exportStamp}.csv`,
                ['Category', 'Commission', 'Platform Fee', 'GST'],
                data.commission.byCategory.map((c) => [c.name, String(Math.round(c.value)), String(Math.round(c.platformFee)), String(Math.round(c.gst))])
              )}
              exportDisabled={data.commission.byCategory.length === 0}
            >
              <div className="grid grid-cols-2 gap-3 mb-4">
                <Kpi label="Commission Total" value={formatMoney(data.commission.total)} />
                <Kpi label="Platform Fee Total" value={formatMoney(data.commission.platformFeeTotal)} />
                <Kpi label="GST (liability)" value={formatMoney(data.revenue.gst.platformFeeGst + data.revenue.gst.commissionGst + data.revenue.gst.serviceGst)} sub={`TDS ${formatMoney(data.revenue.gst.tds)} · TCS ${formatMoney(data.revenue.gst.tcs)}`} />
                <Kpi label="Categories" value={formatCount(data.commission.byCategory.length)} />
              </div>
            </SectionCard>

            {/* ── Provider performance ── */}
            <SectionCard
              title="Provider Performance Report"
              subtitle="Top earners on completed bookings in the period"
              onExport={() => downloadCsv(
                `provider-performance-${exportStamp}.csv`,
                ['Metric', 'Provider', 'Value'],
                [
                  ['Top earning', data.provider.topEarning.name, formatMoney(data.provider.topEarning.amount)],
                  ['Most booked', data.provider.mostBooked.name, `${data.provider.mostBooked.bookings} bookings`],
                  ['Highest rated', data.provider.highestRated.name, data.provider.highestRated.rating.toFixed(2)],
                  ['Inactive providers (in result set)', '—', String(data.provider.inactiveCount)],
                ]
              )}
            >
              <div className="grid grid-cols-2 gap-3">
                <Kpi label="Top Earning" value={data.provider.topEarning.name} sub={formatMoney(data.provider.topEarning.amount)} />
                <Kpi label="Most Booked" value={data.provider.mostBooked.name} sub={`${formatCount(data.provider.mostBooked.bookings)} completed`} />
                <Kpi label="Highest Rated" value={data.provider.highestRated.name} sub={`${data.provider.highestRated.rating.toFixed(2)} ★`} />
                <Kpi label="Inactive Providers" value={formatCount(data.provider.inactiveCount)} sub="in queried result set" />
              </div>
            </SectionCard>

            {/* ── Customers ── */}
            <SectionCard
              title="Customer Report"
              subtitle="Repeat = more than one completed booking in the period"
              onExport={() => downloadCsv(
                `customer-report-${exportStamp}.csv`,
                ['Metric', 'Value'],
                [
                  ['Registered customers (all time)', String(data.customer.total)],
                  ['Repeat customers (period)', String(data.customer.repeat)],
                  ['Top spender name', data.customer.topSpender.name],
                  ['Top spender completed amount', String(Math.round(data.customer.topSpender.amount))],
                ]
              )}
            >
              <div className="grid grid-cols-2 gap-3">
                <Kpi label="Registered Customers" value={formatCount(data.customer.total)} sub="all time (auth-service)" />
                <Kpi label="Repeat Customers" value={formatCount(data.customer.repeat)} sub="in this period" />
                <Kpi label="Top Spender" value={data.customer.topSpender.name} sub={formatMoney(data.customer.topSpender.amount)} />
                <Kpi label="Completed Bookings" value={formatCount(data.booking.completed)} />
              </div>
            </SectionCard>

            {/* ── Refunds ── */}
            <SectionCard
              title="Refund Report"
              subtitle="Completed on refund-completion timestamp; pending on request timestamp"
              onExport={data.refund ? () => downloadCsv(
                `refund-report-${exportStamp}.csv`,
                ['Status', 'Count', 'Amount'],
                [
                  ['Completed', String(data.refund?.completed?.count ?? 0), String(data.refund?.completed?.amount ?? 0)],
                  ['Pending', String(data.refund?.pending?.count ?? 0), String(data.refund?.pending?.amount ?? 0)],
                ]
              ) : undefined}
            >
              {!data.refund ? (
                <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 flex items-center gap-2">
                  <AlertTriangle size={16} className="text-amber-600 shrink-0" />
                  <p className="text-[11px] font-bold text-amber-800">Refund-service source unavailable for this period — no refund figures are shown rather than estimated.</p>
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-3">
                  <Kpi label="Completed Refunds" value={formatMoney(data.refund.completed?.amount)} sub={`${formatCount(data.refund.completed?.count ?? null)} refunds`} />
                  <Kpi label="Pending Refunds" value={formatMoney(data.refund.pending?.amount)} sub={`${formatCount(data.refund.pending?.count ?? null)} requests`} />
                </div>
              )}
            </SectionCard>

            {/* ── Hourly demand ── */}
            <SectionCard
              title="Hourly Demand (IST)"
              subtitle="Bookings created per hour of day"
              onExport={() => downloadCsv(
                `hourly-demand-${exportStamp}.csv`,
                ['Hour', 'Bookings'],
                data.booking.peakHours.map((h) => [h.hour, String(h.bookings)])
              )}
            >
              <div className="h-[220px]">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={data.booking.peakHours} margin={{ top: 5, right: 10, left: -25, bottom: 0 }}>
                    <XAxis dataKey="hour" axisLine={false} tickLine={false} tick={{ fill: '#94a3b8', fontSize: 9 }} interval={2} />
                    <YAxis axisLine={false} tickLine={false} tick={{ fill: '#94a3b8', fontSize: 10 }} allowDecimals={false} />
                    <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#f1f5f9" />
                    <RechartsTooltip />
                    <Bar dataKey="bookings" fill="#c7d2fe" radius={[3, 3, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </SectionCard>
          </div>

          <p className="text-[10px] font-bold text-slate-400">
            Basis: booking creation window ({new Date(data.period.startDate).toLocaleDateString('en-IN')} – {new Date(data.period.endDate).toLocaleDateString('en-IN')}, {data.period.granularity} buckets).
            Revenue/commission/GST lanes are read from applied booking_financial_snapshots (void statuses excluded). GST/TDS/TCS are liabilities, never revenue.
            Settlement, attendance, availability, dispatch, SLA, lead and coupon reports are not offered until a live data source is wired for them.
          </p>
        </>
      )}
    </div>
  );
}

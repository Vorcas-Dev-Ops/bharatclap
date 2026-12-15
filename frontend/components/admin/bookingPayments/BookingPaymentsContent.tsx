"use client";

import React, { useState, useEffect, useCallback } from 'react';
import { Search, Download, RefreshCw, Wallet, Banknote, Clock, CheckCircle2, Inbox, ArrowRight } from 'lucide-react';
import Table from '../common/Table';
import BookingDetails from '../bookings/BookingDetails';
import { apiClient } from '@/config/api';
import { useDebounce } from '@/hooks/useDebounce';
import { downloadCsv } from '@/lib/csv';
import { DATE_DAY_MONTH_SHORT, NUMBER_WHOLE } from '@/lib/format';

const inr = (n: any) => `₹${Number(n || 0).toLocaleString('en-IN', NUMBER_WHOLE)}`;

// Mirrors booking-service deriveSettlementState(). Delinquent = awaiting_remit ∪ awaiting_payment.
const STATE_META: Record<string, { label: string; cls: string }> = {
  settled:            { label: 'Settled',            cls: 'bg-emerald-50 text-emerald-600 border-emerald-200' },
  awaiting_remit:     { label: 'COD not remitted',   cls: 'bg-amber-50 text-amber-700 border-amber-200' },
  awaiting_payment:   { label: 'Payment pending',    cls: 'bg-amber-50 text-amber-700 border-amber-200' },
  awaiting_collection:{ label: 'Awaiting collection', cls: 'bg-slate-50 text-slate-500 border-slate-200 border-dashed' },
};

const METHOD_META: Record<string, string> = {
  cod: 'bg-indigo-50 text-indigo-600',
  online: 'bg-sky-50 text-sky-600',
};

const METHODS = [
  { key: 'all', label: 'All' },
  { key: 'cod', label: 'COD' },
  { key: 'online', label: 'Online' },
];
const SETTLEMENTS = [
  { key: 'all', label: 'All' },
  { key: 'outstanding', label: 'Not settled' },
  { key: 'settled', label: 'Settled' },
  { key: 'awaiting_collection', label: 'Awaiting collection' },
];

const BookingPaymentsContent: React.FC = () => {
  const [rows, setRows] = useState<any[]>([]);
  const [stats, setStats] = useState<any>({});
  const [loading, setLoading] = useState(true);
  const [method, setMethod] = useState('all');
  const [settlement, setSettlement] = useState('all');
  const [searchTerm, setSearchTerm] = useState('');
  const debouncedSearch = useDebounce(searchTerm, 350);
  const [page, setPage] = useState(1);
  const [totalRows, setTotalRows] = useState(0);
  const [pages, setPages] = useState(1);
  const [selected, setSelected] = useState<any | null>(null);
  const limit = 20;

  // Deep-links from dashboard tiles: ?method= & ?settlement= & ?search=
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const p = new URLSearchParams(window.location.search);
    if (p.get('method')) setMethod(p.get('method') as string);
    if (p.get('settlement')) setSettlement(p.get('settlement') as string);
    if (p.get('search')) setSearchTerm(p.get('search') as string);
  }, []);

  const fetchRows = useCallback(async () => {
    try {
      setLoading(true);
      const res = await apiClient.get('/bookings/admin/payment-overview', {
        params: { method, settlement, search: debouncedSearch, page, limit },
      });
      setRows(res.data?.data || []);
      setStats(res.data?.stats || {});
      setTotalRows(res.data?.totalRows || 0);
      setPages(res.data?.pages || 1);
    } catch (err: any) {
      if (err?.response?.status !== 401 && err?.response?.status !== 403) {
        console.error('Error fetching booking payments:', err);
      }
    } finally {
      setLoading(false);
    }
  }, [method, settlement, debouncedSearch, page]);

  useEffect(() => { fetchRows(); }, [fetchRows]);

  useEffect(() => { setPage(1); }, [method, settlement, debouncedSearch]);

  const exportToCSV = () => {
    downloadCsv(
      `booking_payments_${Date.now()}.csv`,
      ['Booking', 'Customer', 'Provider', 'Service', 'Scheduled', 'Amount', 'Method', 'Status'],
      rows.map((b) => [
        b.booking_id || '',
        b.user?.name || b.user_id?.name || 'Customer',
        b.provider?.name || 'Unassigned',
        b.subservice?.service_name || b.subservice?.name || 'N/A',
        b.scheduled_at ? new Date(b.scheduled_at).toLocaleDateString() : '',
        b.payable_amount || 0,
        b.payment_method || '',
        STATE_META[b.payment_state]?.label || b.payment_state || '',
      ])
    );
  };

  const Chip = ({ active, onClick, children }: any) => (
    <button type="button"
      onClick={onClick}
      className={`px-3 py-1.5 rounded-lg text-[11px] font-bold uppercase tracking-wider transition-colors border ${
        active ? 'bg-blue-600 text-white border-blue-600' : 'bg-white text-gray-500 border-gray-200 hover:bg-gray-50'
      }`}
    >
      {children}
    </button>
  );

  const tiles = [
    { title: 'Total Bookings', value: String(stats.total ?? '—'), icon: <Wallet size={16} />, cls: 'text-gray-600 bg-gray-50', sub: 'excl. void' },
    { title: 'COD Delinquent', value: inr(stats.codOutstandingAmount), icon: <Banknote size={16} />, cls: 'text-amber-600 bg-amber-50', sub: `${stats.awaitingRemitCount ?? 0} jobs not remitted` },
    { title: 'Online Pending', value: String(stats.onlinePendingCount ?? '—'), icon: <Clock size={16} />, cls: 'text-amber-600 bg-amber-50', sub: inr(stats.onlineOutstandingAmount) },
    { title: 'Settled', value: String(stats.settledCount ?? '—'), icon: <CheckCircle2 size={16} />, cls: 'text-emerald-600 bg-emerald-50', sub: inr(stats.settledAmount) },
  ];

  return (
    <div className="space-y-6 animate-in fade-in slide-in-from-bottom-4 duration-700">
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-2xl font-black text-gray-900 tracking-tight">Booking Payments</h1>
          <p className="text-[11px] font-bold uppercase tracking-widest text-gray-400 mt-1">
            Booking collection status — delinquent {inr(stats.outstandingAmount)} ({stats.outstandingCount ?? 0} jobs) · Awaiting collection {stats.awaitingCollectionCount ?? 0}
          </p>
        </div>
        <div className="flex gap-2">
          <button type="button" onClick={fetchRows} className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-white border border-gray-200 text-gray-600 text-[11px] font-bold uppercase tracking-wider hover:bg-gray-50">
            <RefreshCw size={13} className={loading ? 'animate-spin' : ''} /> Refresh
          </button>
          <button type="button" onClick={exportToCSV} className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-white border border-gray-200 text-gray-600 text-[11px] font-bold uppercase tracking-wider hover:bg-gray-50">
            <Download size={13} /> Export
          </button>
        </div>
      </div>

      {/* Tiles */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        {tiles.map((t) => (
          <div key={t.title} className="bg-white rounded-2xl border border-gray-100 shadow-sm p-5">
            <div className={`inline-flex items-center justify-center w-9 h-9 rounded-xl ${t.cls} mb-3`}>{t.icon}</div>
            <div className="text-2xl font-black text-gray-900 tracking-tight">{t.value}</div>
            <div className="text-[10px] font-bold uppercase tracking-widest text-gray-400 mt-1">{t.title}</div>
            <div className="text-[11px] text-gray-500 mt-0.5">{t.sub}</div>
          </div>
        ))}
      </div>

      {/* Filters */}
      <div className="bg-white rounded-2xl border border-gray-100 shadow-sm p-4 flex flex-col gap-3">
        <div className="flex flex-wrap gap-2 items-center">
          <span className="text-[10px] font-black uppercase tracking-widest text-gray-400 mr-1">Method</span>
          {METHODS.map((m) => (
            <Chip key={m.key} active={method === m.key} onClick={() => setMethod(m.key)}>{m.label}</Chip>
          ))}
          <span className="text-[10px] font-black uppercase tracking-widest text-gray-400 ml-4 mr-1">Settlement</span>
          {SETTLEMENTS.map((s) => (
            <Chip key={s.key} active={settlement === s.key} onClick={() => setSettlement(s.key)}>{s.label}</Chip>
          ))}
        </div>
        <div className="relative max-w-sm">
          <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
          <input aria-label="Search booking ID, customer name or phone"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Search booking ID, customer name or phone…"
            className="w-full pl-9 pr-3 py-2 rounded-lg border border-gray-200 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/30"
          />
        </div>
      </div>

      {/* Table */}
      <Table
        headers={['Booking', 'Customer', 'Provider', 'Service', 'Scheduled', 'Amount', 'Method', 'Status', '']}
        isLoading={loading}
        pagination={totalRows > 0 ? {
          total: totalRows,
          showingFrom: (page - 1) * limit + 1,
          showingTo: Math.min(page * limit, totalRows),
          onPrev: () => page > 1 && setPage(page - 1),
          onNext: () => page < pages && setPage(page + 1),
        } : undefined}
      >
        {rows.length === 0 ? (
          <tr>
            <td colSpan={9} className="px-6 py-24 text-center">
              <div className="flex flex-col items-center gap-4 opacity-40">
                <Inbox size={40} className="text-gray-400" />
                <p className="text-[11px] font-black uppercase tracking-widest text-gray-500">No bookings in this view</p>
              </div>
            </td>
          </tr>
        ) : rows.map((b) => {
          const st = STATE_META[b.payment_state] || { label: b.payment_state, cls: 'bg-gray-50 text-gray-500 border-gray-200' };
          const mth = METHOD_META[b.payment_method] || 'bg-gray-50 text-gray-500';
          return (
            <tr key={b._id} onClick={() => setSelected(b)} className="hover:bg-gray-50/70 cursor-pointer transition-colors group">
              <td className="px-6 py-3 whitespace-nowrap">
                <div className="flex items-center gap-2">
                  <ArrowRight size={13} className="text-gray-300 group-hover:text-blue-500 transition-colors" />
                  <span className="text-[11px] font-black uppercase tracking-wider text-gray-500">{b.booking_id}</span>
                </div>
              </td>
              <td className="px-6 py-3 whitespace-nowrap">
                <div className="text-sm font-bold text-gray-800">{b.user?.name || 'Customer'}</div>
                <div className="text-[10px] text-gray-400 font-medium">{b.user?.phone || ''}</div>
              </td>
              <td className="px-6 py-3 whitespace-nowrap text-sm text-gray-600">{b.provider?.name || <span className="text-gray-300 font-bold">Unassigned</span>}</td>
              <td className="px-6 py-3 whitespace-nowrap text-sm text-gray-600">{b.subservice?.service_name || b.subservice?.name || 'N/A'}</td>
              <td className="px-6 py-3 whitespace-nowrap text-[11px] font-bold uppercase tracking-wider text-gray-500">
                {b.scheduled_at ? new Date(b.scheduled_at).toLocaleDateString('en-IN', DATE_DAY_MONTH_SHORT) : '—'}
              </td>
              <td className="px-6 py-3 whitespace-nowrap text-sm font-black text-gray-800">{inr(b.payable_amount)}</td>
              <td className="px-6 py-3 whitespace-nowrap">
                <span className={`px-2 py-1 rounded-md text-[10px] font-black uppercase tracking-wider ${mth}`}>{(b.payment_method || '—').toUpperCase()}</span>
              </td>
              <td className="px-6 py-3 whitespace-nowrap">
                <span className={`px-2.5 py-1 rounded-md text-[10px] font-black uppercase tracking-wider border ${st.cls}`}>{st.label}</span>
              </td>
              <td className="px-6 py-3 whitespace-nowrap text-right">
                <span className="text-[10px] font-black uppercase tracking-widest text-blue-500 opacity-0 group-hover:opacity-100 transition-opacity">View</span>
              </td>
            </tr>
          );
        })}
      </Table>

      <BookingDetails booking={selected} onClose={() => setSelected(null)} onRefresh={fetchRows} />
    </div>
  );
};

export default BookingPaymentsContent;

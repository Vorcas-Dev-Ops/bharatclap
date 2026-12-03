"use client";

import React, { useState, useEffect, useCallback } from 'react';
import {
  Search,
  Filter,
  RefreshCcw,
  ChevronLeft,
  ChevronRight,
  ShieldCheck,
  KeyRound,
} from 'lucide-react';
import { API_URL } from '@/config/api';
import { authFetch } from '@/utils/authFetch';
import { useDebounce } from '@/hooks/useDebounce';

/**
 * Admin OTP Audit Log.
 *
 * Displays the delivery *trace* of OTP challenges for Customer web and
 * Partner/Provider apps. This component is intentionally defensive about the
 * security invariants: it renders only the safe server projection (OtpAuditView)
 * and never receives or shows an OTP code or hash — the repository query strips
 * otp_hash and otpAuditService masks/sanitizes every field. There is no column,
 * cell, or export here that could surface digits.
 */

interface OtpAuditRow {
  eventId: string;
  maskedIdentifier: string;
  audience: string;
  purpose: string;
  lifecycleEvent: string;
  status: string;
  channel: string | null;
  deliveryStatus: string | null;
  providerRef: string | null;
  providerCode: string | null;
  failureReason: string;
  attempts: number;
  deliveryAttempts: number;
  correlationId: string | null;
  createdAt: string;
  deliveredAt: string | null;
  consumedAt: string | null;
  lockedAt: string | null;
  expiresAt: string;
}

// Compact page-number list with ellipsis (mirrors UserTable).
function buildPageList(current: number, total: number): (number | 'ellipsis')[] {
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
  const pages: (number | 'ellipsis')[] = [1];
  const start = Math.max(2, current - 1);
  const end = Math.min(total - 1, current + 1);
  if (start > 2) pages.push('ellipsis');
  for (let p = start; p <= end; p++) pages.push(p);
  if (end < total - 1) pages.push('ellipsis');
  pages.push(total);
  return pages;
}

const LIFECYCLE_STYLES: Record<string, string> = {
  'Verified': 'bg-emerald-50 text-emerald-700 border-emerald-100',
  'Issued & delivered': 'bg-blue-50 text-blue-700 border-blue-100',
  'Issued': 'bg-slate-50 text-slate-600 border-slate-100',
  'Pending delivery': 'bg-amber-50 text-amber-700 border-amber-100',
  'Delivery failed': 'bg-red-50 text-red-700 border-red-100',
  'Expired': 'bg-gray-100 text-gray-500 border-gray-200',
  'Locked (max attempts)': 'bg-rose-50 text-rose-700 border-rose-100',
  'Skipped (no provider)': 'bg-violet-50 text-violet-600 border-violet-100',
};

function fmtTime(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString(undefined, {
    year: 'numeric', month: 'short', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
}

const OtpAuditLog: React.FC = () => {
  const [rows, setRows] = useState<OtpAuditRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Pagination (server-driven)
  const [currentPage, setCurrentPage] = useState(1);
  const [totalRows, setTotalRows] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [retentionDays, setRetentionDays] = useState<number | null>(null);
  const pageSize = 20;

  // Filters
  const [audience, setAudience] = useState('');
  const [purpose, setPurpose] = useState('');
  const [status, setStatus] = useState('');
  const [channel, setChannel] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [searchTerm, setSearchTerm] = useState('');
  const debouncedSearch = useDebounce(searchTerm, 350);

  const fetchLog = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);
      const params: Record<string, string> = {
        page: String(currentPage),
        limit: String(pageSize),
      };
      if (audience) params.audience = audience;
      if (purpose) params.purpose = purpose;
      if (status) params.status = status;
      if (channel) params.channel = channel;
      if (fromDate) params.from = fromDate;
      if (toDate) params.to = toDate;
      if (debouncedSearch) params.search = debouncedSearch;

      const qs = new URLSearchParams(params).toString();
      const res = await authFetch(`${API_URL}/users/admin/otp-log?${qs}`);
      if (!res || !res.ok) {
        setError(res?.status === 403
          ? 'You do not have permission to view the OTP audit log.'
          : `Failed to load OTP audit log (status ${res?.status}).`);
        setRows([]);
        return;
      }
      const data = await res.json();
      setRows(Array.isArray(data?.data) ? data.data : []);
      const total = typeof data?.total === 'number' ? data.total : 0;
      setTotalRows(total);
      setTotalPages(data?.pages ?? Math.max(1, Math.ceil(total / pageSize)));
      if (typeof data?.retentionDays === 'number') setRetentionDays(data.retentionDays);
    } catch (err: any) {
      setError(err?.message || 'Unable to reach the OTP audit service.');
      setRows([]);
    } finally {
      setLoading(false);
    }
  }, [currentPage, audience, purpose, status, channel, fromDate, toDate, debouncedSearch]);

  useEffect(() => {
    fetchLog();
  }, [fetchLog]);

  // Reset to page 1 whenever a filter or the search term changes.
  useEffect(() => {
    setCurrentPage(1);
  }, [audience, purpose, status, channel, fromDate, toDate, searchTerm]);

  const activeFilterCount = [audience, purpose, status, channel, fromDate, toDate, searchTerm].filter(Boolean).length;

  const clearFilters = () => {
    setAudience('');
    setPurpose('');
    setStatus('');
    setChannel('');
    setFromDate('');
    setToDate('');
    setSearchTerm('');
  };

  const handlePrev = () => { if (currentPage > 1) setCurrentPage(currentPage - 1); };
  const handleNext = () => { if (currentPage < totalPages) setCurrentPage(currentPage + 1); };

  return (
    <div className="space-y-6 animate-in fade-in slide-in-from-bottom-4 duration-700">
      <div className="flex flex-col md:flex-row justify-between items-start md:items-end gap-4 mb-2">
        <div>
          <h1 className="text-3xl font-black text-gray-900 tracking-tight">OTP <span className="text-blue-600">Audit Log</span></h1>
          <p className="text-xs font-bold text-gray-400 mt-1 uppercase tracking-widest flex items-center gap-1.5">
            <ShieldCheck size={13} className="text-emerald-500" />
            Delivery trace only — OTP codes are never stored or displayed
          </p>
        </div>
        <button type="button"
          className="p-2.5 text-gray-400 hover:text-blue-600 hover:bg-blue-50 rounded-xl transition-all border border-transparent hover:border-blue-100"
          onClick={fetchLog}
          title="Refresh"
        >
          <RefreshCcw size={16} className={loading ? 'animate-spin' : ''} />
        </button>
      </div>

      {/* Control Bar */}
      <div className="bg-white/40 backdrop-blur-xl p-4 rounded-2xl border border-white/60 shadow-sm space-y-3">
        <div className="flex flex-col lg:flex-row items-stretch lg:items-center gap-3">
          <div className="relative w-full lg:max-w-xs group">
            <Search className="absolute left-4 top-1/2 -translate-y-1/2 text-gray-400 group-focus-within:text-blue-500 transition-colors" size={16} />
            <input aria-label="Search masked identifier or reference"
              type="text"
              placeholder="Search masked identifier or reference…"
              value={searchTerm}
              onChange={e => setSearchTerm(e.target.value)}
              className="w-full pl-10 pr-4 py-2.5 bg-white/50 border border-gray-100 focus:border-blue-200 focus:bg-white focus:ring-4 focus:ring-blue-100/50 rounded-xl text-[11px] font-bold text-gray-800 transition-all duration-300 shadow-sm"
            />
          </div>

          <div className="flex items-center gap-2 bg-white/50 px-3 py-2 rounded-xl border border-gray-100">
            <Filter size={14} className="text-gray-400" />
            <select
              value={audience}
              onChange={e => setAudience(e.target.value)}
              className="bg-transparent text-[10px] font-black uppercase tracking-widest text-gray-600 focus:outline-none cursor-pointer appearance-none pr-3"
            >
              <option value="">All Audiences</option>
              <option value="customer">Customer</option>
              <option value="provider">Partner / Provider</option>
            </select>
          </div>

          <div className="flex items-center gap-2 bg-white/50 px-3 py-2 rounded-xl border border-gray-100">
            <select
              value={purpose}
              onChange={e => setPurpose(e.target.value)}
              className="bg-transparent text-[10px] font-black uppercase tracking-widest text-gray-600 focus:outline-none cursor-pointer appearance-none pr-3"
            >
              <option value="">All Purposes</option>
              <option value="LOGIN_REGISTRATION">Login / Registration</option>
              <option value="PASSWORD_RESET">Password Reset</option>
              <option value="PHONE_CHANGE">Phone Change</option>
              <option value="ACCOUNT_DELETION">Account Deletion</option>
            </select>
          </div>

          <div className="flex items-center gap-2 bg-white/50 px-3 py-2 rounded-xl border border-gray-100">
            <select
              value={status}
              onChange={e => setStatus(e.target.value)}
              className="bg-transparent text-[10px] font-black uppercase tracking-widest text-gray-600 focus:outline-none cursor-pointer appearance-none pr-3"
            >
              <option value="">All Statuses</option>
              <option value="active">Active</option>
              <option value="consumed">Verified</option>
              <option value="locked">Locked</option>
            </select>
          </div>

          <div className="flex items-center gap-2 bg-white/50 px-3 py-2 rounded-xl border border-gray-100">
            <select
              value={channel}
              onChange={e => setChannel(e.target.value)}
              className="bg-transparent text-[10px] font-black uppercase tracking-widest text-gray-600 focus:outline-none cursor-pointer appearance-none pr-3"
            >
              <option value="">All Channels</option>
              <option value="sms">SMS</option>
              <option value="email">Email</option>
            </select>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-[10px] font-black uppercase tracking-widest text-gray-500">
            From
            <input
              type="date"
              value={fromDate}
              onChange={e => setFromDate(e.target.value)}
              className="bg-white/60 border border-gray-100 rounded-lg px-2 py-1.5 text-[11px] font-bold text-gray-700 focus:outline-none focus:border-blue-200"
            />
          </label>
          <label className="flex items-center gap-2 text-[10px] font-black uppercase tracking-widest text-gray-500">
            To
            <input
              type="date"
              value={toDate}
              onChange={e => setToDate(e.target.value)}
              className="bg-white/60 border border-gray-100 rounded-lg px-2 py-1.5 text-[11px] font-bold text-gray-700 focus:outline-none focus:border-blue-200"
            />
          </label>
          {activeFilterCount > 0 && (
            <button type="button"
              onClick={clearFilters}
              className="ml-auto text-[10px] font-black uppercase tracking-widest text-blue-600 hover:text-blue-800 transition-colors"
            >
              Clear filters ({activeFilterCount})
            </button>
          )}
        </div>
      </div>

      {/* Table */}
      <div className="bg-white/40 backdrop-blur-xl rounded-2xl border border-white/60 shadow-sm overflow-hidden relative min-h-[460px] flex flex-col">
        <div className="overflow-x-auto flex-1">
          <table className="w-full text-left border-collapse relative z-10">
            <thead>
              <tr className="bg-white/50 border-b border-white/40">
                {['Identifier', 'Audience', 'Purpose', 'Lifecycle', 'Channel', 'Provider Ref', 'Requested', 'Correlation'].map(h => (
                  <th key={h} className="px-5 py-3.5 text-[10px] font-black uppercase tracking-widest text-gray-500 whitespace-nowrap">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr>
                  <td colSpan={8} className="px-6 py-32 text-center">
                    <div className="flex flex-col items-center gap-4">
                      <RefreshCcw size={40} className="text-blue-500 animate-spin opacity-50" />
                      <p className="text-[10px] font-black text-blue-600 uppercase tracking-[0.2em] animate-pulse">Loading OTP trace…</p>
                    </div>
                  </td>
                </tr>
              ) : error ? (
                <tr>
                  <td colSpan={8} className="px-6 py-24 text-center">
                    <div className="flex flex-col items-center gap-3">
                      <KeyRound size={40} className="text-red-400 opacity-60" />
                      <p className="text-sm font-bold text-red-600">{error}</p>
                      <button type="button" onClick={fetchLog} className="text-[10px] font-black uppercase tracking-widest text-blue-600 hover:text-blue-800">Retry</button>
                    </div>
                  </td>
                </tr>
              ) : rows.length > 0 ? (
                rows.map((row) => (
                  <tr key={row.eventId} className="border-b border-white/30 hover:bg-white/40 transition-colors align-top">
                    <td className="px-5 py-4">
                      <div className="font-mono text-[12px] font-bold text-gray-800">{row.maskedIdentifier || '—'}</div>
                      <div className="text-[10px] text-gray-400 font-bold mt-0.5">ID {row.eventId?.slice(0, 8)}</div>
                    </td>
                    <td className="px-5 py-4">
                      <span className={`inline-block px-2 py-1 rounded-md text-[10px] font-black uppercase tracking-wider border ${
                        row.audience?.startsWith('Customer')
                          ? 'bg-blue-50 text-blue-700 border-blue-100'
                          : 'bg-indigo-50 text-indigo-700 border-indigo-100'
                      }`}>
                        {row.audience}
                      </span>
                    </td>
                    <td className="px-5 py-4 text-[11px] font-bold text-gray-600 whitespace-nowrap">
                      {row.purpose?.replace(/_/g, ' ')}
                    </td>
                    <td className="px-5 py-4">
                      <span className={`inline-block px-2.5 py-1 rounded-full text-[10px] font-black uppercase tracking-wider border whitespace-nowrap ${LIFECYCLE_STYLES[row.lifecycleEvent] || 'bg-gray-50 text-gray-600 border-gray-100'}`}>
                        {row.lifecycleEvent}
                      </span>
                      {(row.attempts > 0 || row.deliveryAttempts > 1) && (
                        <div className="text-[9px] text-gray-400 font-bold mt-1">
                          {row.attempts} verify attempt{row.attempts === 1 ? '' : 's'} · {row.deliveryAttempts} send{row.deliveryAttempts === 1 ? '' : 's'}
                        </div>
                      )}
                      {row.failureReason && (
                        <div className="text-[10px] text-red-500 font-bold mt-1 max-w-[220px] truncate" title={row.failureReason}>
                          {row.failureReason}
                        </div>
                      )}
                    </td>
                    <td className="px-5 py-4 text-[11px] font-bold text-gray-600 uppercase">
                      {row.channel || '—'}
                    </td>
                    <td className="px-5 py-4">
                      <div className="font-mono text-[11px] text-gray-600 max-w-[180px] truncate" title={row.providerRef || ''}>
                        {row.providerRef || '—'}
                      </div>
                      {row.providerCode && (
                        <div className="text-[10px] text-gray-400 font-bold">{row.providerCode}</div>
                      )}
                    </td>
                    <td className="px-5 py-4 text-[11px] text-gray-500 font-bold whitespace-nowrap">
                      {fmtTime(row.createdAt)}
                    </td>
                    <td className="px-5 py-4">
                      <div className="font-mono text-[10px] text-gray-400 max-w-[150px] truncate" title={row.correlationId || ''}>
                        {row.correlationId || '—'}
                      </div>
                    </td>
                  </tr>
                ))
              ) : (
                <tr>
                  <td colSpan={8} className="px-6 py-32 text-center">
                    <div className="flex flex-col items-center gap-6 opacity-40 grayscale">
                      <div className="w-24 h-24 bg-gray-100 rounded-full flex items-center justify-center">
                        <Search size={48} className="text-gray-400" />
                      </div>
                      <div>
                        <p className="text-lg font-black text-gray-900 tracking-tight">No OTP events found</p>
                        <p className="text-xs font-bold text-gray-400 mt-1 uppercase tracking-widest">Adjust your filters or date range</p>
                      </div>
                    </div>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination Footer */}
        <div className="p-5 border-t border-white/20 flex flex-col md:flex-row items-center justify-between gap-4 bg-white/10">
          <div className="flex flex-col items-start md:items-center gap-1">
            <span className="text-[10px] font-black uppercase tracking-widest text-gray-500">
              {totalRows === 0
                ? 'No records'
                : `Page ${currentPage} of ${totalPages} · ${totalRows.toLocaleString()} event${totalRows === 1 ? '' : 's'}`}
            </span>
            {retentionDays != null && (
              <span className="text-[9px] font-bold text-gray-400 uppercase tracking-widest">
                Retention {retentionDays} days · auto-purged
              </span>
            )}
          </div>

          {totalPages > 1 && (
            <div className="flex items-center gap-2">
              <button type="button"
                onClick={handlePrev}
                disabled={currentPage === 1}
                className="p-2 rounded-lg bg-white border border-gray-100 text-gray-400 hover:text-blue-600 hover:bg-blue-50 disabled:opacity-30 disabled:cursor-not-allowed transition-all shadow-sm"
              >
                <ChevronLeft size={16} />
              </button>
              <div className="flex items-center gap-1.5">
                {buildPageList(currentPage, totalPages).map((page, idx) =>
                  typeof page === 'number' ? (
                    <button type="button"
                      key={`page-${page}`}
                      onClick={() => setCurrentPage(page)}
                      className={`min-w-[32px] h-8 px-2 rounded-lg text-[10px] font-black uppercase tracking-widest transition-all duration-300 shadow-sm border ${currentPage === page
                        ? 'bg-blue-600 text-white border-blue-600 shadow-blue-600/20'
                        : 'bg-white text-gray-500 border-gray-100 hover:border-blue-200 hover:bg-blue-50'
                        }`}
                    >
                      {page}
                    </button>
                  ) : (
                    <span key={`ellipsis-${idx}`} className="min-w-[16px] h-8 px-1 text-[10px] font-black text-gray-400">…</span>
                  )
                )}
              </div>
              <button type="button"
                onClick={handleNext}
                disabled={currentPage >= totalPages}
                className="p-2 rounded-lg bg-white border border-gray-100 text-gray-400 hover:text-blue-600 hover:bg-blue-50 disabled:opacity-30 disabled:cursor-not-allowed transition-all shadow-sm"
              >
                <ChevronRight size={16} />
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default OtpAuditLog;

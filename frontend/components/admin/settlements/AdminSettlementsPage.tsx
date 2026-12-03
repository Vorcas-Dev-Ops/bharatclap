"use client";

import React, { useState, useEffect } from 'react';
import {
  Wallet, ArrowUpRight, Clock, AlertTriangle, CheckCircle2, XCircle,
  Download, RefreshCcw, Search, Filter, ShieldAlert, Building2, User, FileSpreadsheet, X, Calendar
} from 'lucide-react';

import { API_URL, apiClient } from '@/config/api';
import { authHeaders } from '@/utils/sessionToken';
import { downloadCsv } from '@/lib/csv';

export default function AdminSettlementsPage() {
  const [loading, setLoading] = useState(true);
  const [stats, setStats] = useState<any>({
    totalPendingHold: 0,
    totalReadyForPayout: 0,
    totalPaid: 0,
    totalCodOutstanding: 0,
    overdueCod: 0,
    failedPayouts: 0,
  });
  const [settlements, setSettlements] = useState<any[]>([]);
  const [activeTab, setActiveTab] = useState<string>('All');
  const [searchTerm, setSearchTerm] = useState<string>('');
  const [actionLoadingId, setActionLoadingId] = useState<string | null>(null);
  const [selectedSettlement, setSelectedSettlement] = useState<any>(null);
  const [period, setPeriod] = useState<'all' | 'today' | '7days' | '30days' | 'custom'>('all');
  const [fromDate, setFromDate] = useState<string>('');
  const [toDate, setToDate] = useState<string>('');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [showBatchModal, setShowBatchModal] = useState<boolean>(false);
  const [batchLoading, setBatchLoading] = useState<boolean>(false);
  const [forceRetryTarget, setForceRetryTarget] = useState<any>(null);
  const [bankHolds, setBankHolds] = useState<any[]>([]);
  const [bankHoldStats, setBankHoldStats] = useState<any>(null);
  const [holdsLoading, setHoldsLoading] = useState<boolean>(false);

  useEffect(() => {
    fetchSettlements();
  }, []);

  // The browser session is the httpOnly cookie. The in-memory token is only
  // attached when this page still holds one.
  const getAuthHeaders = () => authHeaders();

  // Money that reached ready_for_payout but cannot be paid because the bank
  // account is not verified. Fed by GET /providers/admin/payout-holds.
  const fetchBankHolds = async () => {
    try {
      setHoldsLoading(true);
      const res = await apiClient.get(`${API_URL}/providers/admin/payout-holds`, {
        headers: getAuthHeaders(),
        withCredentials: true,
        params: { limit: 50 },
      });
      setBankHolds(Array.isArray(res.data?.holds) ? res.data.holds : []);
      setBankHoldStats(res.data?.stats || null);
    } catch (err: any) {
      console.warn('Error fetching payout holds:', err?.response?.data || err?.message || err);
      setBankHolds([]);
      setBankHoldStats(null);
    } finally {
      setHoldsLoading(false);
    }
  };

  const fetchSettlements = async () => {
    try {
      setLoading(true);
      const response = await apiClient.get(`${API_URL}/providers/admin/settlements`, {
        headers: getAuthHeaders(),
        withCredentials: true,
      });

      if (response.data) {
        setStats(response.data.stats || {});
        setSettlements(Array.isArray(response.data.settlements) ? response.data.settlements : []);
        setSelectedIds([]);
      }
    } catch (err: any) {
      console.warn('Error fetching settlements:', err?.response?.data || err?.message || err);
    } finally {
      setLoading(false);
      void fetchBankHolds();
    }
  };

  const toggleSelectId = (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    setSelectedIds(prev => (prev.includes(id) ? prev.filter(item => item !== id) : [...prev, id]));
  };

  const toggleSelectAllEligible = () => {
    const readyIds = filteredSettlements.filter(s => s.status === 'ready_for_payout').map(s => s._id);
    if (selectedIds.length === readyIds.length && readyIds.length > 0) {
      setSelectedIds([]);
    } else {
      setSelectedIds(readyIds);
    }
  };

  const handleBatchPayoutSubmit = async () => {
    if (selectedIds.length === 0) return;
    try {
      setBatchLoading(true);
      const res = await apiClient.post(
        `${API_URL}/providers/admin/settlements/batch-payout`,
        { settlement_ids: selectedIds },
        { headers: getAuthHeaders(), withCredentials: true }
      );

      alert(res.data?.message || `Batch processing initiated for ${selectedIds.length} settlements!`);
      setShowBatchModal(false);
      setSelectedIds([]);
      await fetchSettlements();
    } catch (err: any) {
      alert('Batch payout processing failed: ' + (err?.response?.data?.message || err.message));
    } finally {
      setBatchLoading(false);
    }
  };

  const handleAction = async (id: string, action: 'approve' | 'hold' | 'retry') => {
    try {
      setActionLoadingId(id);
      await apiClient.post(
        `${API_URL}/providers/admin/settlements/${id}/action`,
        { action },
        { headers: getAuthHeaders(), withCredentials: true }
      );
      await fetchSettlements();
    } catch (err: any) {
      alert('Action failed: ' + (err?.response?.data?.message || err.message));
    } finally {
      setActionLoadingId(null);
    }
  };

  const handleForceRetryConfirm = async () => {
    if (!forceRetryTarget) return;
    await handleAction(forceRetryTarget._id, 'retry');
    setForceRetryTarget(null);
  };

  const handleReleasePayout = async (id: string) => {
    if (!window.confirm('Are you sure you want to trigger payout release for this settlement?')) return;
    try {
      setActionLoadingId(id);
      const res = await apiClient.post(
        `${API_URL}/providers/admin/settlements/${id}/release-payout`,
        {},
        { headers: getAuthHeaders(), withCredentials: true }
      );
      alert(res.data?.message || 'Payout released successfully');
      await fetchSettlements();
    } catch (err: any) {
      alert('Payout release failed: ' + (err?.response?.data?.message || err.message));
    } finally {
      setActionLoadingId(null);
    }
  };

  const exportCsv = () => {
    if (settlements.length === 0) return;
    downloadCsv(
      `settlements_report_${new Date().toISOString().split('T')[0]}.csv`,
      ['Booking ID', 'Payment Type', 'Gross Amount (₹)', 'Commission (₹)', 'GST (₹)', 'Net Payable (₹)', 'Status', 'Hold Ends / Due', 'Paid At'],
      settlements.map(s => [
        s.booking_display_id || s.booking_id,
        (s.payment_type || 'online').toUpperCase(),
        s.gross_amount || 0,
        s.commission_amount || 0,
        s.gst_on_commission || 0,
        s.net_payable_amount || 0,
        s.status,
        s.hold_ends_at ? new Date(s.hold_ends_at).toLocaleDateString() : 'N/A',
        s.paid_at ? new Date(s.paid_at).toLocaleDateString() : 'Unpaid',
      ])
    );
  };

  const filteredSettlements = settlements.filter(s => {
    // 1. Period filter
    if (period !== 'all') {
      const now = new Date();
      const itemTime = new Date(s.createdAt || s.updatedAt).getTime();

      if (period === 'today') {
        const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
        if (itemTime < todayStart) return false;
      } else if (period === '7days') {
        const cutoff = new Date(now).setDate(now.getDate() - 7);
        if (itemTime < cutoff) return false;
      } else if (period === '30days') {
        const cutoff = new Date(now).setDate(now.getDate() - 30);
        if (itemTime < cutoff) return false;
      } else if (period === 'custom') {
        const start = fromDate ? new Date(fromDate + "T00:00:00").getTime() : null;
        const end = toDate ? new Date(toDate + "T23:59:59.999").getTime() : null;
        if (start && itemTime < start) return false;
        if (end && itemTime > end) return false;
      }
    }

    // 2. Tab filter
    const matchTab =
      activeTab === 'All' ||
      (activeTab === 'pending_hold' && s.status === 'pending_hold') ||
      (activeTab === 'ready_for_payout' && s.status === 'ready_for_payout') ||
      (activeTab === 'paid' && s.status === 'paid') ||
      (activeTab === 'cod_pending' && s.status === 'cod_pending') ||
      (activeTab === 'held_by_admin' && s.status === 'held_by_admin') ||
      (activeTab === 'failed' && s.status === 'failed');

    // 3. Search filter
    const q = searchTerm.toLowerCase();
    const matchSearch =
      !q ||
      String(s.booking_display_id || s.booking_id).toLowerCase().includes(q) ||
      String(s.provider_id?.name || s.provider_id?.bankDetails?.accountHolderName || '').toLowerCase().includes(q) ||
      String(s.service_name || s.variant_name || '').toLowerCase().includes(q) ||
      String(s.status).toLowerCase().includes(q) ||
      String(s.payment_type).toLowerCase().includes(q);

    return matchTab && matchSearch;
  });

  return (
    // ponytail: Compact layout to eliminate empty space and slide elements left
    <div className="space-y-4 animate-in fade-in duration-500 pb-6">
      {/* Page Title & Actions */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-black text-gray-900 tracking-tight">
            Settlement & <span className="text-blue-600">Payout Engine</span>
          </h1>
          <p className="text-[11px] font-bold text-gray-500 mt-0.5">
            Automated double-entry platform settlement, commission distribution, and provider bank payouts
          </p>
        </div>
        <div className="flex items-center gap-2">
          {selectedIds.length > 0 && (
            <button type="button"
              onClick={() => setShowBatchModal(true)}
              className="flex items-center gap-1.5 px-3.5 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-black uppercase tracking-wider shadow-xs transition-all animate-pulse"
            >
              <ArrowUpRight size={14} />
              Process Selected Batch ({selectedIds.length})
            </button>
          )}
          <button type="button"
            onClick={fetchSettlements}
            className="p-2 bg-white border border-gray-200 hover:border-gray-300 rounded-xl text-gray-600 shadow-2xs transition-all"
            title="Refresh Settlements"
          >
            <RefreshCcw size={15} className={loading ? 'animate-spin' : ''} />
          </button>
          <button type="button"
            onClick={exportCsv}
            className="flex items-center gap-1.5 px-3.5 py-2 bg-gray-900 hover:bg-gray-800 text-white rounded-xl text-xs font-black uppercase tracking-wider shadow-xs transition-all"
          >
            <Download size={14} />
            Export CSV
          </button>
        </div>
      </div>

      {/* Overview Stat Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="bg-white p-3.5 rounded-2xl border border-gray-100 shadow-2xs space-y-1">
          <div className="flex items-center justify-between text-amber-600">
            <span className="text-[10px] font-black uppercase tracking-widest text-gray-400">Pending Hold (3-Day)</span>
            <Clock size={16} />
          </div>
          <p className="text-xl font-black text-gray-900">₹{Number(stats.totalPendingHold || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</p>
          <p className="text-[9px] font-bold text-gray-400">Escrow hold before release</p>
        </div>

        <div className="bg-white p-3.5 rounded-2xl border border-blue-100 shadow-2xs space-y-1">
          <div className="flex items-center justify-between text-blue-600">
            <span className="text-[10px] font-black uppercase tracking-widest text-gray-400">Ready For Payout</span>
            <ArrowUpRight size={16} />
          </div>
          <p className="text-xl font-black text-blue-600">₹{Number(stats.totalReadyForPayout || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</p>
          <p className="text-[9px] font-bold text-blue-400">Verified & approved for transfer</p>
        </div>

        <div className="bg-white p-3.5 rounded-2xl border border-green-100 shadow-2xs space-y-1">
          <div className="flex items-center justify-between text-green-600">
            <span className="text-[10px] font-black uppercase tracking-widest text-gray-400">Total Paid Out</span>
            <CheckCircle2 size={16} />
          </div>
          <p className="text-xl font-black text-green-600">₹{Number(stats.totalPaid || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</p>
          <p className="text-[9px] font-bold text-green-500">Transferred to provider bank</p>
        </div>

        <div className="bg-white p-3.5 rounded-2xl border border-purple-100 shadow-2xs space-y-1">
          <div className="flex items-center justify-between text-purple-600">
            <span className="text-[10px] font-black uppercase tracking-widest text-gray-400">COD Dues Outstanding</span>
            <Wallet size={16} />
          </div>
          <p className="text-xl font-black text-purple-600">₹{Number(stats.totalCodOutstanding || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</p>
          <p className="text-[9px] font-bold text-purple-400">Commission owed by providers</p>
        </div>
      </div>

      {/* Bank Verification Holds (money stuck in ready_for_payout) */}
      {(bankHolds.length > 0 || holdsLoading) && (
        <div className="bg-white rounded-2xl border border-amber-200 shadow-2xs overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 bg-amber-50/60 border-b border-amber-100">
            <div className="flex items-center gap-2">
              <ShieldAlert className="text-amber-600" size={16} />
              <div>
                <h2 className="text-xs font-black uppercase tracking-wider text-amber-800">Bank Verification Holds</h2>
                <p className="text-[10px] font-bold text-amber-600">
                  {Number(bankHoldStats?.heldCount || 0)} settlement(s) worth ₹{Number(bankHoldStats?.heldAmount || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} across {Number(bankHoldStats?.providerCount || 0)} provider(s)
                  {Number(bankHoldStats?.manualAttentionCount || 0) > 0 && (
                    <> · {Number(bankHoldStats.manualAttentionCount)} need manual attention (₹{Number(bankHoldStats.manualAttentionAmount || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })})</>
                  )}
                </p>
              </div>
            </div>
            <button type="button"
              onClick={fetchBankHolds}
              className="p-1.5 bg-white border border-amber-200 hover:border-amber-300 rounded-lg text-amber-600 transition-all"
              title="Refresh holds"
            >
              <RefreshCcw size={13} className={holdsLoading ? 'animate-spin' : ''} />
            </button>
          </div>

          {bankHolds.length === 0 ? (
            <p className="text-[11px] font-bold text-gray-400 text-center py-5">Loading holds…</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-[11px]">
                <thead>
                  <tr className="bg-gray-50/80 border-b border-gray-100 text-[9px] font-black uppercase tracking-wider text-gray-400">
                    <th className="px-2 py-2">Provider</th>
                    <th className="px-2 py-2">Booking</th>
                    <th className="px-2 py-2">Held Amount</th>
                    <th className="px-2 py-2">Bank Status</th>
                    <th className="px-2 py-2">Why It Is Held</th>
                    <th className="px-2 py-2">Attempts</th>
                    <th className="px-2 py-2">Held For</th>
                    <th className="px-2 py-2">Provider Told</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-50">
                  {bankHolds.map((h) => (
                    <tr key={h.settlementId} className="hover:bg-amber-50/30 transition-colors">
                      <td className="px-2 py-1.5">
                        <p className="font-bold text-gray-800">{h.providerName || '—'}</p>
                        <p className="text-[9px] font-bold text-gray-400">
                          {h.providerCode || ''}{h.providerPhone ? ` · ${h.providerPhone}` : ''}
                        </p>
                      </td>
                      <td className="px-2 py-1.5 font-black text-gray-900">{h.bookingDisplayId || '—'}</td>
                      <td className="px-2 py-1.5 font-black text-gray-900 whitespace-nowrap">₹{Number(h.netPayableAmount || 0).toFixed(2)}</td>
                      <td className="px-2 py-1.5">
                        <span className={`px-1.5 py-0.5 rounded text-[9px] font-black uppercase whitespace-nowrap ${
                          h.bankStatus === 'rejected' ? 'bg-rose-50 text-rose-600 border border-rose-100'
                            : h.bankStatus === 'verified' ? 'bg-emerald-50 text-emerald-600 border border-emerald-100'
                            : 'bg-amber-50 text-amber-700 border border-amber-100'
                        }`}>
                          {h.bankStatus}{h.razorpayAccountStatus ? ` / ${h.razorpayAccountStatus}` : ''}
                        </span>
                      </td>
                      <td className="px-2 py-1.5 max-w-[280px]">
                        {h.manualAttentionRequired && (
                          <span className="inline-flex items-center gap-1 mr-1.5 px-1.5 py-0.5 rounded bg-rose-600 text-white text-[8px] font-black uppercase tracking-wider">
                            <AlertTriangle size={9} /> Manual
                          </span>
                        )}
                        <span className="text-gray-600 font-medium" title={h.reason}>{h.reason}</span>
                        {h.accountNumberLast4 && (
                          <p className="text-[9px] font-bold text-gray-400 mt-0.5">
                            {h.bankName} · ••••{h.accountNumberLast4} · {h.ifscCode}
                          </p>
                        )}
                      </td>
                      <td className="px-2 py-1.5 font-bold text-gray-700 whitespace-nowrap">
                        {Number(h.validationAttempts || 0)}/3
                        {h.lastValidationAttemptAt && (
                          <p className="text-[9px] font-bold text-gray-400">
                            last {new Date(h.lastValidationAttemptAt).toLocaleString('en-IN')}
                          </p>
                        )}
                      </td>
                      <td className="px-2 py-1.5 font-bold text-gray-700 whitespace-nowrap">
                        {h.heldDays === null ? '—' : `${h.heldDays} d`}
                      </td>
                      <td className="px-2 py-1.5 text-[10px] font-bold whitespace-nowrap">
                        {h.payoutHoldNotifiedAt
                          ? <span className="text-emerald-600">{new Date(h.payoutHoldNotifiedAt).toLocaleDateString('en-IN')}</span>
                          : <span className="text-gray-400">Not yet</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* ━━━ Period Filter Bar (Compact Left Aligned) ━━━ */}
      <div className="bg-white p-3 rounded-2xl border border-gray-100 shadow-2xs flex flex-wrap items-center justify-start gap-3">
        <div className="flex items-center gap-2">
          <div className="p-1.5 bg-blue-50 text-blue-600 rounded-lg">
            <Calendar size={14} />
          </div>
          <span className="text-xs font-black text-gray-900 uppercase tracking-wider">Period:</span>
          <div className="flex flex-wrap items-center gap-1 ml-1">
            {[
              { id: 'all', label: 'All Time' },
              { id: 'today', label: 'Today' },
              { id: '7days', label: '7 Days' },
              { id: '30days', label: '30 Days' },
              { id: 'custom', label: 'Custom Range' },
            ].map(p => (
              <button type="button"
                key={p.id}
                onClick={() => setPeriod(p.id as any)}
                className={`px-3 py-1 rounded-lg text-xs font-bold transition-all ${
                  period === p.id
                    ? 'bg-blue-600 text-white shadow-2xs'
                    : 'bg-gray-50 text-gray-600 hover:bg-gray-100'
                }`}
              >
                {p.label}
              </button>
            ))}
          </div>
        </div>

        {period === 'custom' && (
          <div className="flex items-center gap-2 animate-in fade-in duration-200 ml-auto sm:ml-0">
            <div className="flex items-center gap-1.5">
              <span className="text-[10px] font-black text-gray-400 uppercase tracking-widest">From:</span>
              <input
                type="date"
                value={fromDate}
                onChange={e => setFromDate(e.target.value)}
                className="px-2.5 py-1 text-xs font-bold bg-gray-50 border border-gray-200 rounded-lg focus:outline-none focus:border-blue-600"
              />
            </div>
            <div className="flex items-center gap-1.5">
              <span className="text-[10px] font-black text-gray-400 uppercase tracking-widest">To:</span>
              <input
                type="date"
                value={toDate}
                onChange={e => setToDate(e.target.value)}
                className="px-2.5 py-1 text-xs font-bold bg-gray-50 border border-gray-200 rounded-lg focus:outline-none focus:border-blue-600"
              />
            </div>
            {(fromDate || toDate) && (
              <button type="button"
                onClick={() => { setFromDate(''); setToDate(''); }}
                className="text-[10px] font-black text-blue-600 hover:underline px-1"
              >
                Clear
              </button>
            )}
          </div>
        )}
      </div>

      {/* Filter Tabs & Search (Slid Left & Compact) */}
      <div className="flex flex-col sm:flex-row gap-3 justify-start items-stretch sm:items-center">
        <div className="relative w-full sm:w-72">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" size={14} />
          <input aria-label="Search Booking ID or status"
            type="text"
            placeholder="Search Booking ID or status..."
            value={searchTerm}
            onChange={e => setSearchTerm(e.target.value)}
            className="w-full pl-8 pr-3 py-2 bg-white border border-gray-200 rounded-xl text-xs font-bold text-gray-800 shadow-2xs focus:outline-none focus:border-blue-500"
          />
        </div>

        <div className="flex border-b border-gray-100 overflow-x-auto">
          {[
            { id: 'All', label: 'All' },
            { id: 'pending_hold', label: 'Pending Hold' },
            { id: 'ready_for_payout', label: 'Ready' },
            { id: 'paid', label: 'Paid' },
            { id: 'cod_pending', label: 'COD Dues' },
            { id: 'held_by_admin', label: 'Held' },
            { id: 'failed', label: 'Failed' },
          ].map(tab => (
            <button type="button"
              key={tab.id}
              onClick={() => setActiveTab(tab.id)}
              className={`pb-2 px-3 text-[10px] font-black uppercase tracking-wider transition-all border-b-2 whitespace-nowrap ${
                activeTab === tab.id ? 'text-blue-600 border-blue-600' : 'text-gray-400 border-transparent hover:text-gray-600'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {/* Settlements Table (Compact & Full Actions Visibility) */}
      <div className="bg-white rounded-2xl border border-gray-100 shadow-2xs overflow-x-auto">
        <table className="w-full text-left border-collapse text-[11px]">
          <thead>
            <tr className="bg-gray-50/80 border-b border-gray-100 text-[10px] font-black uppercase tracking-wider text-gray-400">
              <th className="pl-2 pr-1 py-2 w-6">
                <input
                  type="checkbox"
                  onChange={toggleSelectAllEligible}
                  checked={
                    selectedIds.length > 0 &&
                    selectedIds.length === filteredSettlements.filter(s => s.status === 'ready_for_payout').length
                  }
                  className="rounded border-gray-300 text-blue-600 focus:ring-blue-500 cursor-pointer"
                />
              </th>
              <th className="px-1 py-2">Booking ID</th>
              <th className="px-1 py-2">Service</th>
              <th className="px-1 py-2">Provider</th>
              <th className="px-1 py-2">Type</th>
              <th className="px-1 py-2">Gross</th>
              <th className="px-1 py-2">Comm.</th>
              <th className="px-1 py-2">GST</th>
              <th className="px-1 py-2">Net Payable</th>
              <th className="px-1 py-2">Bank</th>
              <th className="px-1 py-2">Status</th>
              <th className="pr-2 pl-1 py-2 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-50 text-[11px]">
            {filteredSettlements.length === 0 ? (
              <tr key="no-settlement-records">
                <td colSpan={12} className="text-center py-6 text-gray-400 font-bold">
                  No settlement records found.
                </td>
              </tr>
            ) : (
              filteredSettlements.map((s, idx) => (
                <tr key={s._id || s.id || `settlement-${idx}`} className={`hover:bg-blue-50/20 transition-colors cursor-pointer ${selectedIds.includes(s._id) ? 'bg-blue-50/40' : ''}`} onClick={() => setSelectedSettlement(s)}>
                  <td className="pl-2 pr-1 py-1.5" onClick={e => e.stopPropagation()}>
                    {s.status === 'ready_for_payout' ? (
                      <input
                        type="checkbox"
                        checked={selectedIds.includes(s._id)}
                        onChange={e => toggleSelectId(s._id, e as any)}
                        className="rounded border-gray-300 text-blue-600 focus:ring-blue-500 cursor-pointer"
                      />
                    ) : (
                      <span className="w-3 h-3 inline-block" />
                    )}
                  </td>
                  <td className="px-1 py-1.5 font-black text-gray-900 max-w-[110px] truncate" title={s.booking_display_id || s.booking_id}>
                    {s.booking_display_id || s.booking_id}
                  </td>
                  <td className="px-1 py-1.5 max-w-[95px]">
                    <span className="inline-block font-bold text-purple-700 bg-purple-50 border border-purple-100 px-1 py-0.5 rounded text-[9px] truncate max-w-full" title={s.service_name || s.variant_name || 'Home Service'}>
                      🛠️ {s.service_name || s.variant_name || 'Home Service'}
                    </span>
                  </td>
                  <td className="px-1 py-1.5 max-w-[105px]">
                    <p className="font-bold text-gray-800 truncate" title={s.provider_id?.name || s.provider_id?.bankDetails?.accountHolderName || 'Provider'}>
                      {s.provider_id?.name || s.provider_id?.bankDetails?.accountHolderName || s.provider_id?.businessName || 'Provider'}
                    </p>
                    <p className="text-[9px] font-bold text-gray-400 truncate">
                      ID: {String(s.provider_id?.provider_code || s.provider_id?._id || s.provider_id || '').slice(-8).toUpperCase()}
                    </p>
                  </td>
                  <td className="px-1 py-1.5">
                    <span className={`px-1 py-0.5 rounded text-[8px] font-black uppercase ${
                      s.payment_type === 'online' ? 'bg-blue-50 text-blue-600 border border-blue-100' : 'bg-purple-50 text-purple-600 border border-purple-100'
                    }`}>
                      {s.payment_type}
                    </span>
                  </td>
                  <td className="px-1 py-1.5 font-bold text-gray-900 whitespace-nowrap">₹{Number(s.gross_amount || 0).toFixed(2)}</td>
                  <td className="px-1 py-1.5 font-bold text-gray-500 whitespace-nowrap">₹{Number(s.commission_amount || 0).toFixed(2)}</td>
                  <td className="px-1 py-1.5 font-bold text-gray-500 whitespace-nowrap">₹{Number(s.gst_on_commission || 0).toFixed(2)}</td>
                  <td className="px-1 py-1.5 whitespace-nowrap">
                    <span className="font-black text-green-600 block">
                      ₹{Number(s.payment_type === 'online' ? s.net_payable_amount : s.cod_due_amount || 0).toFixed(2)}
                    </span>
                    {s.payment_type === 'cod' && (
                      <span className="text-[8px] font-bold text-purple-600 block leading-tight">COD Due</span>
                    )}
                  </td>
                  <td className="px-1 py-1.5">
                    {(() => {
                      const bs = s.provider_id?.bankDetails?.status;
                      return bs === 'verified'
                        ? <span className="px-1 py-0.5 rounded text-[8px] font-black uppercase bg-green-50 text-green-700 border border-green-100 whitespace-nowrap">✓ Verified</span>
                        : bs === 'failed'
                        ? <span className="px-1 py-0.5 rounded text-[8px] font-black uppercase bg-red-50 text-red-600 border border-red-100 whitespace-nowrap">✗ Failed</span>
                        : <span className="px-1 py-0.5 rounded text-[8px] font-black uppercase bg-amber-50 text-amber-600 border border-amber-100 whitespace-nowrap">~ Pending</span>;
                    })()}
                  </td>
                  <td className="px-1 py-1.5">
                    <span className={`px-1 py-0.5 rounded text-[8px] font-black uppercase tracking-wider whitespace-nowrap ${
                      s.status === 'paid' ? 'bg-green-100 text-green-700' :
                      s.status === 'ready_for_payout' ? 'bg-blue-100 text-blue-700' :
                      s.status === 'pending_hold' ? 'bg-amber-100 text-amber-700' :
                      s.status === 'cod_pending' ? 'bg-purple-100 text-purple-700' :
                      'bg-red-100 text-red-700'
                    }`}>
                      {s.status.replace(/_/g, ' ')}
                    </span>
                  </td>
                  <td className="pr-2 pl-1 py-1.5 text-right whitespace-nowrap">
                    <div className="flex items-center justify-end gap-1">
                      {s.status === 'ready_for_payout' && (
                        <button type="button"
                          onClick={() => handleReleasePayout(s._id)}
                          disabled={actionLoadingId === s._id}
                          className="px-2 py-0.5 bg-green-600 hover:bg-green-700 text-white rounded text-[9px] font-black uppercase tracking-wider transition-all shadow-2xs"
                        >
                          Release
                        </button>
                      )}

                      {s.status === 'ready_for_payout' && s.provider_id?.bankDetails?.status !== 'verified' && (
                        <span className="px-1.5 py-0.5 bg-amber-100 text-amber-700 rounded text-[8px] font-black uppercase tracking-wider border border-amber-200" title="Bank not verified — payout will skip each cycle until verified">
                          Bank ⚠
                        </span>
                      )}

                      {s.status === 'pending_hold' && (
                        <button type="button"
                          onClick={() => handleAction(s._id, 'approve')}
                          disabled={actionLoadingId === s._id}
                          className="px-2 py-0.5 bg-blue-50 text-blue-600 hover:bg-blue-600 hover:text-white rounded text-[9px] font-black uppercase tracking-wider transition-all"
                        >
                          Approve Early
                        </button>
                      )}

                      {s.status === 'failed' && (
                        <button type="button"
                          onClick={() => setForceRetryTarget(s)}
                          disabled={actionLoadingId === s._id}
                          className="px-2 py-0.5 bg-orange-50 text-orange-600 hover:bg-orange-500 hover:text-white rounded text-[9px] font-black uppercase tracking-wider transition-all border border-orange-200"
                        >
                          Force Retry
                        </button>
                      )}

                      {s.status === 'held_by_admin' && !s.is_non_retryable && (
                        <button type="button"
                          onClick={() => handleAction(s._id, 'approve')}
                          disabled={actionLoadingId === s._id}
                          className="px-2 py-0.5 bg-purple-50 text-purple-700 hover:bg-purple-600 hover:text-white rounded text-[9px] font-black uppercase tracking-wider transition-all"
                        >
                          Release Hold
                        </button>
                      )}

                      {s.status === 'held_by_admin' && s.is_non_retryable && (
                        <button type="button"
                          onClick={() => setForceRetryTarget(s)}
                          disabled={actionLoadingId === s._id}
                          className="px-2 py-0.5 bg-orange-50 text-orange-600 hover:bg-orange-500 hover:text-white rounded text-[9px] font-black uppercase tracking-wider transition-all border border-orange-200"
                        >
                          Force Retry
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      {/* ━━━ Settlement Timeline Drawer ━━━ */}
      {selectedSettlement && (
        <div className="fixed inset-0 bg-black/30 z-50 flex justify-end" onClick={() => setSelectedSettlement(null)}>
          <div className="w-full max-w-md bg-white h-full shadow-2xl p-6 overflow-y-auto animate-in slide-in-from-right duration-300" onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-6">
              <h3 className="text-lg font-black text-gray-900">Settlement Timeline</h3>
              <button type="button" onClick={() => setSelectedSettlement(null)} className="p-2 hover:bg-gray-100 rounded-xl"><X size={16} /></button>
            </div>
            <div className="space-y-3 mb-6">
              <div className="flex justify-between text-xs">
                <span className="font-bold text-gray-500">Booking</span>
                <span className="font-black text-gray-900">{selectedSettlement.booking_display_id}</span>
              </div>
              <div className="flex justify-between text-xs">
                <span className="font-bold text-gray-500">Type</span>
                <span className={`font-black uppercase ${selectedSettlement.payment_type === 'cod' ? 'text-purple-600' : 'text-blue-600'}`}>{selectedSettlement.payment_type}</span>
              </div>
              <div className="flex justify-between text-xs">
                <span className="font-bold text-gray-500">Gross Amount</span>
                <span className="font-black text-gray-900">₹{Number(selectedSettlement.gross_amount || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
              </div>
              <div className="flex justify-between text-xs">
                <span className="font-bold text-gray-500">Commission</span>
                <span className="font-bold text-gray-600">₹{Number(selectedSettlement.commission_amount || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
              </div>
              <div className="flex justify-between text-xs">
                <span className="font-bold text-gray-500">Net Payable</span>
                <span className="font-black text-emerald-600">₹{Number(selectedSettlement.net_payable_amount || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
              </div>
              <div className="flex justify-between text-xs">
                <span className="font-bold text-gray-500">Status</span>
                <span className="font-black text-gray-900 uppercase">{selectedSettlement.status?.replace(/_/g, ' ')}</span>
              </div>
              {selectedSettlement.utr_number && (
                <div className="flex justify-between text-xs">
                  <span className="font-bold text-gray-500">UTR</span>
                  <span className="font-bold text-gray-700">{selectedSettlement.utr_number}</span>
                </div>
              )}
            </div>
            <h4 className="text-xs font-black text-gray-900 mb-4 uppercase tracking-wider">Audit Trail</h4>
            <div className="relative pl-6 border-l-2 border-gray-200 space-y-6">
              {(selectedSettlement.audit_trail || []).map((entry: any, idx: number) => (
                <div key={idx} className="relative">
                  <div className="absolute -left-[25px] w-3 h-3 rounded-full bg-blue-500 border-2 border-white" />
                  <p className="text-xs font-black text-gray-900">{entry.action?.replace(/_/g, ' ')}</p>
                  <p className="text-[10px] font-bold text-gray-400">{entry.notes}</p>
                  <p className="text-[9px] font-bold text-gray-300 mt-0.5">
                    {entry.timestamp ? new Date(entry.timestamp).toLocaleString('en-IN') : '—'}
                    {entry.performed_by && entry.performed_by !== 'system'
                      ? ` • by ${entry.performed_by_name || entry.performed_by}`
                      : ''}
                  </p>
                </div>
              ))}
              {(!selectedSettlement.audit_trail || selectedSettlement.audit_trail.length === 0) && (
                <p className="text-xs text-gray-400 font-bold">No audit trail recorded for this settlement.</p>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ━━━ Batch Payout Confirmation Modal ━━━ */}
      {showBatchModal && (
        <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4" onClick={() => setShowBatchModal(false)}>
          <div className="bg-white rounded-3xl p-6 max-w-md w-full shadow-2xl space-y-6 animate-in zoom-in-95 duration-200" onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-3">
                <div className="p-3 bg-blue-50 text-blue-600 rounded-2xl">
                  <ArrowUpRight size={20} />
                </div>
                <div>
                  <h3 className="text-base font-black text-gray-900">Confirm Batch Payout</h3>
                  <p className="text-xs text-gray-500 font-bold">RazorpayX Money Movement</p>
                </div>
              </div>
              <button type="button" onClick={() => setShowBatchModal(false)} className="p-2 hover:bg-gray-100 rounded-xl text-gray-400">
                <X size={18} />
              </button>
            </div>

            <div className="bg-gray-50 p-4 rounded-2xl space-y-3">
              <div className="flex justify-between text-xs">
                <span className="font-bold text-gray-500">Selected Providers:</span>
                <span className="font-black text-gray-900">{selectedIds.length} Settlements</span>
              </div>
              <div className="flex justify-between text-xs">
                <span className="font-bold text-gray-500">Total Net Payout:</span>
                <span className="font-black text-emerald-600 text-sm">
                  ₹{Number(settlements.filter(s => selectedIds.includes(s._id)).reduce((sum, s) => sum + (s.net_payable_amount || 0), 0)).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </span>
              </div>
              <div className="flex justify-between text-xs">
                <span className="font-bold text-gray-500">Execution Mode:</span>
                <span className="font-bold text-blue-600">Asynchronous Batch (Atomic Claim)</span>
              </div>
            </div>

            <p className="text-[11px] font-bold text-gray-400">
              Each settlement will be atomically claimed (`ready_for_payout` → `processing`) with a permanent idempotency key (`bharatclap:settlement:id:payout`). Zero duplicate transfer risk.
            </p>

            <div className="flex gap-3 pt-2">
              <button type="button"
                onClick={() => setShowBatchModal(false)}
                disabled={batchLoading}
                className="flex-1 py-3 bg-gray-100 hover:bg-gray-200 text-gray-700 rounded-2xl text-xs font-black uppercase tracking-wider transition-all"
              >
                Cancel
              </button>
              <button type="button"
                onClick={handleBatchPayoutSubmit}
                disabled={batchLoading}
                className="flex-1 py-3 bg-blue-600 hover:bg-blue-700 text-white rounded-2xl text-xs font-black uppercase tracking-wider shadow-md transition-all flex items-center justify-center gap-2"
              >
                {batchLoading ? <RefreshCcw size={14} className="animate-spin" /> : <ArrowUpRight size={14} />}
                Confirm & Dispatch
              </button>
            </div>
          </div>
        </div>
      )}
      {/* ━━━ Force Retry (Override) Confirmation Dialog ━━━ */}
      {forceRetryTarget && (
        <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4" onClick={() => setForceRetryTarget(null)}>
          <div className="bg-white rounded-3xl p-6 max-w-sm w-full shadow-2xl space-y-5 animate-in zoom-in-95 duration-200" onClick={e => e.stopPropagation()}>
            <div className="flex items-start gap-3">
              <div className="p-3 bg-orange-50 text-orange-500 rounded-2xl shrink-0">
                <ShieldAlert size={20} />
              </div>
              <div>
                <h3 className="text-base font-black text-gray-900">Force Retry (Override)?</h3>
                <p className="text-xs text-gray-500 font-bold mt-0.5">
                  Booking {forceRetryTarget.booking_display_id} · ₹{Number(forceRetryTarget.net_payable_amount || 0).toFixed(2)}
                </p>
              </div>
            </div>

            <div className="bg-orange-50 border border-orange-100 rounded-2xl p-4 space-y-1.5">
              <p className="text-[11px] font-black text-orange-700 uppercase tracking-wider mb-2">This action will:</p>
              <p className="text-xs font-bold text-gray-700">• Reset the payout attempt counter to 0</p>
              <p className="text-xs font-bold text-gray-700">• Clear the non-retryable flag</p>
              <p className="text-xs font-bold text-gray-700">• Re-enter the settlement into the payout queue</p>
              <p className="text-xs font-bold text-gray-700">• Allow the payout process to run again</p>
            </div>

            {forceRetryTarget.failure_reason && (
              <div className="bg-gray-50 rounded-xl p-3">
                <p className="text-[10px] font-black text-gray-400 uppercase tracking-wider mb-1">Previous failure reason</p>
                <p className="text-xs font-bold text-gray-600">{forceRetryTarget.failure_reason}</p>
              </div>
            )}

            <div className="flex gap-3">
              <button type="button"
                onClick={() => setForceRetryTarget(null)}
                disabled={actionLoadingId === forceRetryTarget._id}
                className="flex-1 py-3 bg-gray-100 hover:bg-gray-200 text-gray-700 rounded-2xl text-xs font-black uppercase tracking-wider transition-all"
              >
                Cancel
              </button>
              <button type="button"
                onClick={handleForceRetryConfirm}
                disabled={actionLoadingId === forceRetryTarget._id}
                className="flex-1 py-3 bg-orange-500 hover:bg-orange-600 text-white rounded-2xl text-xs font-black uppercase tracking-wider shadow-md transition-all flex items-center justify-center gap-2"
              >
                {actionLoadingId === forceRetryTarget._id
                  ? <RefreshCcw size={14} className="animate-spin" />
                  : <ShieldAlert size={14} />}
                Confirm Override
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

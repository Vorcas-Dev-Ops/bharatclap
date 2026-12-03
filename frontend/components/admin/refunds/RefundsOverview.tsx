"use client";

import React, { useState, useEffect } from 'react';
import { refundService, RefundStats } from '@/services/refund.service';
import type { RefundsTabKey } from './types';

interface RefundsOverviewProps {
  onNavigate: (tab: RefundsTabKey) => void;
}

export default function RefundsOverview({ onNavigate }: RefundsOverviewProps) {
  const [stats, setStats] = useState<RefundStats>({
    totalRefundsToday: 0,
    amountRefundedToday: 0,
    pendingApproval: 0,
    processing: 0,
    failed: 0,
    walletRefunds: 0,
    gatewayRefunds: 0,
  });

  const [loading, setLoading] = useState(true);

  useEffect(() => {
    async function loadStats() {
      try {
        setLoading(true);
        const data = await refundService.getStats();
        setStats(data);
      } finally {
        setLoading(false);
      }
    }
    loadStats();
  }, []);

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-black text-slate-800 tracking-tight">Refund Management Suite</h1>
          <p className="text-xs text-slate-500 font-medium mt-1">Real-time status, dispute resolution, and immutable ledgers</p>
        </div>
        <div className="flex items-center gap-2">
          <button type="button"
            onClick={() => onNavigate('pending')}
            className="px-4 py-2 bg-amber-500 hover:bg-amber-600 text-white text-xs font-bold rounded-xl transition shadow-sm"
          >
            Pending Approvals ({stats.pendingApproval})
          </button>
          <button type="button"
            onClick={() => onNavigate('policies')}
            className="px-4 py-2 bg-slate-800 hover:bg-slate-900 text-white text-xs font-bold rounded-xl transition shadow-sm"
          >
            Policy Rules
          </button>
        </div>
      </div>

      {/* KPI Grid */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <button type="button" onClick={() => onNavigate('pending')} className="text-left p-5 bg-white rounded-2xl border border-slate-200/80 shadow-sm hover:border-indigo-200 transition">
          <p className="text-xs font-bold text-slate-400 uppercase tracking-wider">Refunds Today</p>
          <h3 className="text-2xl font-black text-slate-800 mt-1">{loading ? '…' : stats.totalRefundsToday}</h3>
          <p className="text-xs text-slate-500 mt-1">&#8377;{stats.amountRefundedToday.toLocaleString()} total value</p>
        </button>

        <button type="button" onClick={() => onNavigate('pending')} className="text-left p-5 bg-white rounded-2xl border border-slate-200/80 shadow-sm hover:border-amber-200 transition">
          <p className="text-xs font-bold text-amber-500 uppercase tracking-wider">Pending Review</p>
          <h3 className="text-2xl font-black text-amber-600 mt-1">{loading ? '…' : stats.pendingApproval}</h3>
          <p className="text-xs text-slate-500 mt-1">Requires admin approval</p>
        </button>

        <div className="p-5 bg-white rounded-2xl border border-slate-200/80 shadow-sm">
          <p className="text-xs font-bold text-indigo-500 uppercase tracking-wider">Wallet vs Gateway</p>
          <h3 className="text-2xl font-black text-slate-800 mt-1">{loading ? '…' : `${stats.walletRefunds} : ${stats.gatewayRefunds}`}</h3>
          <p className="text-xs text-slate-500 mt-1">Instant wallet vs payment gateway</p>
        </div>

        <div className="p-5 bg-white rounded-2xl border border-slate-200/80 shadow-sm">
          <p className="text-xs font-bold text-rose-500 uppercase tracking-wider">Failed / Retries</p>
          <h3 className="text-2xl font-black text-rose-600 mt-1">{loading ? '…' : stats.failed}</h3>
          <p className="text-xs text-slate-500 mt-1">Gateway timeout retry queue</p>
        </div>
      </div>
    </div>
  );
}

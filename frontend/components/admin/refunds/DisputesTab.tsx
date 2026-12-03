"use client";

import React, { useState, useEffect } from 'react';
import { refundService, PendingRefundItem } from '@/services/refund.service';
import EmptyState from '@/components/common/EmptyState';
import type { RefundsTabKey } from './types';

interface DisputesTabProps {
  onNavigate: (tab: RefundsTabKey) => void;
}

export default function DisputesTab({ onNavigate }: DisputesTabProps) {
  const [disputes, setDisputes] = useState<PendingRefundItem[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const loadDisputes = async () => {
      try {
        setLoading(true);
        const items = await refundService.getPending();
        // Dispute-flagged cases are the pending refunds raised through arbitration
        setDisputes(items.filter(i =>
          String(i.status || '').toLowerCase().includes('dispute') ||
          String(i.reason || '').toLowerCase().includes('dispute')
        ));
      } finally {
        setLoading(false);
      }
    };
    loadDisputes();
  }, []);

  const handleRuling = async (id: string, action: 'approve' | 'reject') => {
    const success = await refundService.processAction(id, action, 'Dispute arbitration ruling');
    if (success) {
      setDisputes(prev => prev.filter(item => item.id !== id));
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-black text-slate-800">Customer &amp; Provider Disputes</h1>
        <p className="text-xs text-slate-500 font-medium mt-1">Review evidence, service logs, and issue final rulings</p>
      </div>

      {loading ? (
        <div className="p-12 text-center text-slate-400 font-semibold animate-pulse">Loading dispute queue...</div>
      ) : disputes.length === 0 ? (
        <EmptyState
          title="No Open Disputes"
          description="Dispute-flagged refund cases raised through arbitration will appear here for admin review."
          actionText="View All Pending Refunds"
          onAction={() => onNavigate('pending')}
        />
      ) : (
        <div className="bg-white rounded-2xl border border-slate-200/80 shadow-sm overflow-hidden">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200 font-bold text-slate-500 uppercase tracking-wider">
                <th className="p-4">Refund ID</th>
                <th className="p-4">Customer</th>
                <th className="p-4">Provider</th>
                <th className="p-4">Amount</th>
                <th className="p-4">Reason</th>
                <th className="p-4">SLA Timer</th>
                <th className="p-4">Ruling</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 font-medium text-slate-700">
              {disputes.map((item) => (
                <tr key={item.id} className="hover:bg-slate-50/50">
                  <td className="p-4 font-mono font-bold text-indigo-600">{item.id}</td>
                  <td className="p-4">{item.customer}</td>
                  <td className="p-4">{item.provider}</td>
                  <td className="p-4 font-bold text-slate-900">&#8377;{item.amount}</td>
                  <td className="p-4 max-w-xs truncate">{item.reason}</td>
                  <td className="p-4"><span className="px-2 py-1 bg-amber-50 text-amber-600 rounded font-bold">{item.slaMinutesLeft}m left</span></td>
                  <td className="p-4 space-x-2">
                    <button type="button"
                      onClick={() => handleRuling(item.id, 'approve')}
                      className="px-3 py-1.5 bg-emerald-600 text-white rounded-lg font-bold hover:bg-emerald-700 transition"
                    >
                      Rule for Customer
                    </button>
                    <button type="button"
                      onClick={() => handleRuling(item.id, 'reject')}
                      className="px-3 py-1.5 bg-rose-600 text-white rounded-lg font-bold hover:bg-rose-700 transition"
                    >
                      Rule for Provider
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

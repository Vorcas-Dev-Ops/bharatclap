'use client';

import React, { useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { Gift, Search, RefreshCw, Layers, ShieldCheck, Clock, Award, Filter, Edit3, PauseCircle, PlayCircle } from 'lucide-react';
import { API_URL } from '@/config/api';
import { authFetch } from '@/utils/authFetch';
import SubscriptionManagementModal from './SubscriptionManagementModal';
import DispatchPauseModal from './DispatchPauseModal';
import { DATE_SHORT } from '@/lib/format';

export default function SubscriptionsPage() {
  const searchParams = useSearchParams();
  const [providers, setProviders] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [filterStatus, setFilterStatus] = useState(() => searchParams.get('filter') || 'all');
  const [selectedProvider, setSelectedProvider] = useState<any | null>(null);
  // Per-partner dispatch pause (see DispatchPauseModal).
  const [pauseModalProvider, setPauseModalProvider] = useState<any | null>(null);

  const fetchProviders = async () => {
    setLoading(true);
    try {
      const res = await authFetch(`${API_URL}/providers/?limit=200`);
      if (res.ok) {
        const data = await res.json();
        setProviders(data.data || data);
      }
    } catch (err) {
      console.error('Failed to load subscriptions:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchProviders();
  }, []);

  const filteredProviders = providers.filter(p => {
    const userName = p.user_id?.name || 'Unknown Expert';
    const phone = p.user_id?.phone || '';
    const matchesSearch =
      userName.toLowerCase().includes(search.toLowerCase()) ||
      phone.includes(search) ||
      p._id.includes(search);

    if (!matchesSearch) return false;

    // The /providers list returns raw snake_case rows — camelCase keys here
    // silently matched nothing and every tab looked empty.
    const endsWithinWeek = (d?: string) => {
      if (!d) return false;
      const t = new Date(d).getTime();
      const now = Date.now();
      return t > now && t <= now + 7 * 86400000;
    };
    // Paid access tiers win over the billing model (see the backend cascade).
    const hasPaidTier = (prov: any) => prov.access_mode === 'premium' || prov.access_mode === 'sponsored';

    if (filterStatus === 'free_trial') return !hasPaidTier(p) && p.subscription_type === 'free_trial';
    if (filterStatus === 'grace_period') return p.subscription_status === 'grace_period';
    if (filterStatus === 'expiring') return (p.subscription_status === 'active' || p.subscription_status === 'expiring') && endsWithinWeek(p.subscription_end_date);
    if (filterStatus === 'premium') return p.access_mode === 'premium';
    if (filterStatus === 'sponsored') return p.access_mode === 'sponsored';
    if (filterStatus === 'expired') return p.subscription_status === 'expired';
    // Dispatch eligibility pause is a separate axis from the billing model.
    if (filterStatus === 'paused') return Boolean(p.dispatch_paused);
    // Same cascade as the dashboard's plan buckets (tier first, then model) so the
    // tile numbers and the rows behind each filter always agree.
    if (filterStatus === 'wallet_based') return !hasPaidTier(p) && p.subscription_type !== 'free_trial';

    return true;
  });

  return (
    <div className="space-y-8 animate-in fade-in slide-in-from-bottom-4 duration-700 pb-12 p-6 max-w-7xl mx-auto">
      {/* Top Header */}
      <div className="bg-white p-6 rounded-3xl border border-slate-100 shadow-sm flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="flex items-start gap-4">
          <div className="p-3.5 bg-gradient-to-br from-indigo-500 to-purple-600 rounded-2xl text-white shadow-md shadow-indigo-500/20 shrink-0 mt-1">
            <Gift size={24} />
          </div>
          <div>
            <h1 className="text-3xl font-black text-slate-900 tracking-tight">
              Provider Subscription <span className="text-indigo-600">Management</span>
            </h1>
            <p className="text-xs text-slate-500 font-semibold mt-1">
              Grant Free Access, set trial durations, manage Premium/Sponsored tiers, and monitor active Grace Periods.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-3 shrink-0">
          <a
            href="/admin/settings/policies"
            className="flex items-center gap-2 px-4 py-2.5 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 font-bold text-xs rounded-xl transition border border-indigo-100 shadow-sm"
          >
            <Layers className="w-4 h-4 text-indigo-600" />
            Subscription Policies
          </a>
          <button type="button"
            onClick={fetchProviders}
            className="flex items-center gap-2 px-4 py-2.5 bg-slate-100 hover:bg-slate-200 text-slate-800 font-bold text-xs rounded-xl transition shadow-sm"
          >
            <RefreshCw className={`w-3.5 h-3.5 text-indigo-600 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>
      </div>

      {/* Filter Bar */}
      <div className="flex flex-col sm:flex-row items-center justify-between gap-4 bg-white p-4 rounded-3xl border border-slate-100 shadow-sm">
        <div className="relative w-full sm:w-80">
          <Search className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400" />
          <input aria-label="Search provider name, phone, ID"
            type="text"
            placeholder="Search provider name, phone, ID..."
            value={search}
            onChange={e => setSearch(e.target.value)}
            className="w-full pl-10 pr-4 py-2 bg-slate-50 text-xs font-bold text-slate-900 rounded-xl border border-slate-200/80 focus:bg-white focus:border-indigo-600 focus:outline-none transition-all"
          />
        </div>

        <div className="flex items-center gap-2 overflow-x-auto w-full sm:w-auto pb-1 sm:pb-0">
          {[
            { id: 'all', label: 'All Providers' },
            { id: 'free_trial', label: 'Free Access' },
            { id: 'premium', label: 'Premium' },
            { id: 'sponsored', label: 'Sponsored' },
            { id: 'expiring', label: 'Expiring Soon' },
            { id: 'grace_period', label: 'Grace Period' },
            { id: 'expired', label: 'Expired' },
            { id: 'wallet_based', label: 'Standard Wallet' },
            { id: 'paused', label: 'Dispatch Paused' },
          ].map(tab => (
            <button type="button"
              key={tab.id}
              onClick={() => setFilterStatus(tab.id)}
              className={`px-3.5 py-1.5 rounded-xl text-xs font-bold whitespace-nowrap transition-all ${
                filterStatus === tab.id
                  ? 'bg-slate-900 text-white shadow-sm'
                  : 'bg-white border border-slate-200/80 text-slate-600 hover:bg-slate-50'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {/* Providers Table */}
      <div className="bg-white rounded-3xl border border-slate-100 shadow-sm overflow-hidden">
        {loading ? (
          <div className="p-12 text-center text-xs font-bold text-slate-400">Loading providers list...</div>
        ) : filteredProviders.length === 0 ? (
          <div className="p-12 text-center text-xs font-bold text-slate-400">No matching providers found.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-slate-50 text-slate-500 font-bold text-xs border-b border-slate-100">
                  <th className="py-3.5 px-5">Provider</th>
                  <th className="py-3.5 px-5">Subscription Mode</th>
                  <th className="py-3.5 px-5">Access Mode</th>
                  <th className="py-3.5 px-5">Status</th>
                  <th className="py-3.5 px-5">Valid Till</th>
                  <th className="py-3.5 px-5">Wallet Credit</th>
                  <th className="py-3.5 px-5">Dispatch</th>
                  <th className="py-3.5 px-5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs font-semibold text-slate-700">
                {filteredProviders.map(p => {
                  const userName = p.user_id?.name || 'Service Expert';
                  const userPhone = p.user_id?.phone || 'N/A';

                  return (
                    <tr key={p._id} className="hover:bg-slate-50/80 transition-colors">
                      <td className="py-4 px-5">
                        <div className="font-bold text-slate-900">{userName}</div>
                        <div className="text-[11px] text-slate-400 font-medium">{userPhone}</div>
                      </td>
                      <td className="py-4 px-5">
                        <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-bold ${
                          p.subscription_type === 'free_trial'
                            ? 'bg-emerald-50 text-emerald-700 border border-emerald-100'
                            : 'bg-indigo-50 text-indigo-700 border border-indigo-100'
                        }`}>
                          {p.subscription_type === 'free_trial' ? 'Free Access' : 'Standard Wallet'}
                        </span>
                      </td>
                      <td className="py-4 px-5 capitalize font-bold text-slate-800">
                        {p.access_mode || 'standard'}
                      </td>
                      <td className="py-4 px-5">
                        <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-bold ${
                          p.subscription_status === 'grace_period'
                            ? 'bg-amber-50 text-amber-700 border border-amber-100'
                            : p.subscription_status === 'expiring'
                            ? 'bg-orange-50 text-orange-700 border border-orange-100'
                            : p.subscription_status === 'expired'
                            ? 'bg-rose-50 text-rose-700 border border-rose-100'
                            : p.subscription_status === 'active'
                            ? 'bg-emerald-50 text-emerald-700 border border-emerald-100'
                            : 'bg-slate-100 text-slate-600'
                        }`}>
                          {(p.subscription_status || 'active').replace(/_/g, ' ')}
                        </span>
                      </td>
                      <td className="py-4 px-5 text-[11px] font-bold text-slate-600">
                        {(() => {
                          const raw = p.subscription_status === 'grace_period' ? p.grace_period_end : p.subscription_end_date;
                          if (!raw) return <span className="text-slate-400">—</span>;
                          const d = new Date(raw);
                          const soon = d.getTime() - Date.now() <= 7 * 86400000;
                          return <span className={soon ? 'text-amber-600' : ''} title={p.subscription_status === 'grace_period' ? 'Grace period ends' : 'Subscription ends'}>
                            {isNaN(d.getTime()) ? '—' : d.toLocaleDateString('en-IN', DATE_SHORT)}
                          </span>;
                        })()}
                      </td>
                      <td className="py-4 px-5 font-black text-slate-900">
                        ₹{p.walletBalance ?? p.wallet_balance ?? 0}
                      </td>
                      <td className="py-4 px-5">
                        <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-bold ${
                          p.dispatch_paused
                            ? 'bg-amber-50 text-amber-700 border border-amber-100'
                            : 'bg-emerald-50 text-emerald-700 border border-emerald-100'
                        }`}>
                          {p.dispatch_paused ? 'Paused' : 'Active'}
                        </span>
                        {p.dispatch_paused && p.dispatch_paused_reason && (
                          <p className="mt-1 text-[10px] font-medium text-slate-400 max-w-[170px] truncate" title={p.dispatch_paused_reason}>
                            {p.dispatch_paused_reason}
                          </p>
                        )}
                      </td>
                      <td className="py-4 px-5 text-right">
                        <div className="flex items-center justify-end gap-2">
                          <button type="button"
                            onClick={() => setPauseModalProvider(p)}
                            className={`px-3.5 py-1.5 font-bold text-xs rounded-xl transition inline-flex items-center gap-1.5 ${
                              p.dispatch_paused
                                ? 'bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-100'
                                : 'bg-amber-50 hover:bg-amber-100 text-amber-700 border border-amber-100'
                            }`}
                            title={p.dispatch_paused ? 'Resume dispatch for this partner' : 'Pause dispatch for this partner'}
                          >
                            {p.dispatch_paused ? <PlayCircle className="w-3.5 h-3.5" /> : <PauseCircle className="w-3.5 h-3.5" />}
                            {p.dispatch_paused ? 'Resume' : 'Pause'}
                          </button>
                          <button type="button"
                            onClick={() => setSelectedProvider(p)}
                            className="px-3.5 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-800 font-bold text-xs rounded-xl transition inline-flex items-center gap-1.5"
                          >
                            <Edit3 className="w-3.5 h-3.5 text-indigo-600" />
                            Manage Access
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {selectedProvider && (
        <SubscriptionManagementModal
          isOpen={Boolean(selectedProvider)}
          provider={selectedProvider}
          onClose={() => setSelectedProvider(null)}
          onSuccess={() => {
            setSelectedProvider(null);
            fetchProviders();
          }}
          onRefresh={fetchProviders}
        />
      )}

      {pauseModalProvider && (
        <DispatchPauseModal
          isOpen={Boolean(pauseModalProvider)}
          provider={pauseModalProvider}
          onClose={() => setPauseModalProvider(null)}
          onSuccess={fetchProviders}
        />
      )}
    </div>
  );
}

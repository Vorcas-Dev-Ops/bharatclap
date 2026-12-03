"use client";

import React, { useState, useEffect } from 'react';
import { authFetch } from '@/utils/authFetch';
import { API_URL } from '@/config/api';
import Link from 'next/link';
import {
  User, ShieldCheck, Star, MapPin, DollarSign, Wallet, Calendar,
  Phone, Mail, Navigation, TrendingUp, RefreshCw, Activity, Layers,
} from 'lucide-react';

export interface Provider360Props {
  providerId: string;
}

type Tab = 'overview' | 'performance' | 'bookings' | 'payouts' | 'wallet' | 'reviews';

export default function Provider360Profile({ providerId }: Provider360Props) {
  const [activeTab, setActiveTab] = useState<Tab>('overview');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [provider, setProvider] = useState<any>(null);

  const fmtDate = (v?: string | null) =>
    v && !Number.isNaN(new Date(v).getTime()) ? new Date(v).toLocaleDateString() : '—';
  const inr = (v?: number | null) =>
    v == null ? '—' : `₹${Number(v).toLocaleString('en-IN')}`;

  const fetchProvider360 = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await authFetch(`${API_URL}/v1/admin/providers/${providerId}/360`);
      if (!res.ok) throw new Error(`HTTP Error ${res.status}`);
      const data = await res.json();
      if (data.success && data.data) {
        const d = data.data;
        setProvider({
          _id: d._id || providerId,
          provider_code: d.provider_code || `PROV-${providerId.slice(-6).toUpperCase()}`,
          name: d.name || '—',
          phone: d.phone || '',
          email: d.email || '',
          status: d.status || 'unknown',
          kyc_status: d.kycStatus || 'unknown',
          serviceCategory: d.serviceCategory || '—',
          experience_years: d.experienceYears ?? null,
          rating: d.rating ?? null,
          rating_count: Array.isArray(d.reviews) ? d.reviews.length : 0,
          totalJobs: Array.isArray(d.bookings) ? d.bookings.length : 0,
          completedJobs: d.totalJobsCompleted || 0,
          location: d.location || null,
          wallet: d.wallet || null,
          performance: d.performance || null,
          bookings: (d.bookings || []).map((b: any) => ({
            id: b.booking_id || b._id,
            service: b.service_title || 'Service Booking',
            customer: b.customer_name || b.client || '—',
            date: b.scheduled_at?.split('T')[0] || null,
            amount: b.service_price || b.total_amount || 0,
            status: b.status,
          })),
          payouts: (d.payouts || []).map((p: any) => ({
            id: p.payout_id || p._id || p.id,
            amount: p.net_amount ?? p.amount ?? 0,
            method: p.method || p.mode || '—',
            status: p.status || '—',
            date: (p.created_at || p.createdAt || p.completed_at)?.split('T')?.[0] || null,
          })),
          reviews: (d.reviews || []).map((r: any) => ({
            rating: r.rating ?? null,
            comment: r.comment || r.review_text || '',
            customer: r.customer_name || r.user_name || '—',
            date: (r.created_at || r.createdAt)?.split('T')?.[0] || null,
          })),
        });
      } else {
        throw new Error(data.message || 'Failed to fetch provider 360 data');
      }
    } catch (err: any) {
      setError(err?.message || 'Unable to load provider profile');
      setProvider(null);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchProvider360();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [providerId]);

  if (loading) {
    return (
      <div className="min-h-[500px] flex flex-col items-center justify-center space-y-4">
        <RefreshCw className="w-8 h-8 text-indigo-600 animate-spin" />
        <p className="text-xs font-semibold text-slate-500">Loading Provider 360° Profile...</p>
      </div>
    );
  }

  if (error || !provider) {
    return (
      <div className="bg-white rounded-3xl border border-slate-200 shadow-sm p-12 text-center space-y-4">
        <div className="w-12 h-12 rounded-full bg-rose-50 text-rose-600 flex items-center justify-center mx-auto">
          <Activity size={22} />
        </div>
        <h3 className="text-sm font-bold text-slate-900 uppercase tracking-wider">Profile Unavailable</h3>
        <p className="text-xs text-slate-500 max-w-sm mx-auto">{error || 'No provider data could be loaded.'}</p>
        <button type="button" onClick={fetchProvider360} className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold rounded-xl transition">
          Retry
        </button>
      </div>
    );
  }

  const tabs: { id: Tab; label: string; icon: any }[] = [
    { id: 'overview', label: 'Overview', icon: User },
    { id: 'performance', label: 'Performance', icon: TrendingUp },
    { id: 'bookings', label: 'Bookings', icon: Calendar },
    { id: 'payouts', label: 'Payouts', icon: DollarSign },
    { id: 'wallet', label: 'Wallet & COD', icon: Wallet },
    { id: 'reviews', label: 'Reviews', icon: Star },
  ];

  return (
    <div className="space-y-6 pb-20 font-sans text-slate-800">
      {/* ── Header ── */}
      <div className="bg-white rounded-3xl p-6 border border-slate-200 shadow-sm space-y-6">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-6">
          <div className="flex items-start gap-4">
            <div className="w-20 h-20 rounded-2xl bg-gradient-to-br from-indigo-500 to-purple-600 flex items-center justify-center text-white text-2xl font-black shadow-md shrink-0">
              {String(provider.name).split(' ').map((n: string) => n[0]).join('').slice(0, 2).toUpperCase()}
            </div>
            <div>
              <div className="flex items-center gap-3 flex-wrap">
                <h1 className="text-2xl font-black text-slate-900 tracking-tight">{provider.name}</h1>
                <span className="px-2.5 py-1 rounded-full bg-slate-100 text-slate-700 text-xs font-bold font-mono">
                  {provider.provider_code}
                </span>
                <span className={`px-2.5 py-1 rounded-full text-xs font-bold flex items-center gap-1 ${
                  provider.kyc_status === 'verified' ? 'bg-emerald-50 text-emerald-700 border border-emerald-200' : 'bg-amber-50 text-amber-700 border border-amber-200'
                }`}>
                  <ShieldCheck size={14} /> KYC {String(provider.kyc_status).toUpperCase()}
                </span>
                <span className="px-2.5 py-1 rounded-full bg-slate-800 text-white text-xs font-bold">
                  {String(provider.status).toUpperCase()}
                </span>
              </div>
              <p className="text-xs text-slate-500 mt-1 flex items-center gap-4 flex-wrap">
                <span className="flex items-center gap-1"><Phone size={12} /> {provider.phone || '—'}</span>
                <span className="flex items-center gap-1"><Mail size={12} /> {provider.email || '—'}</span>
                <span className="flex items-center gap-1"><Layers size={12} /> {provider.serviceCategory}</span>
                <span className="flex items-center gap-1 text-amber-600 font-bold">
                  <Star size={12} fill="currentColor" /> {provider.rating != null ? provider.rating : '—'}
                  <span className="text-slate-400 font-medium">({provider.rating_count} reviews)</span>
                </span>
              </p>
            </div>
          </div>

          {/* Quick Stats Pill */}
          <div className="flex items-center gap-4 bg-slate-50 p-4 rounded-2xl border border-slate-100 shrink-0">
            <div className="text-center px-3 border-r border-slate-200">
              <p className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">Wallet Balance</p>
              <p className="text-base font-black text-slate-900">{inr(provider.wallet?.balance)}</p>
            </div>
            <div className="text-center px-3 border-r border-slate-200">
              <p className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">COD Due</p>
              <p className="text-base font-black text-amber-600">{inr(provider.wallet?.codCollectedToday)}</p>
            </div>
            <div className="text-center px-3">
              <p className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">Completion</p>
              <p className="text-base font-black text-emerald-600">{provider.performance?.completionRate ? `${provider.performance.completionRate}%` : '—'}</p>
            </div>
          </div>
        </div>

        {/* Management links to existing admin pages (no fake inline actions) */}
        <div className="pt-4 border-t border-slate-100 flex items-center gap-2 flex-wrap text-xs">
          <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 mr-2">Manage:</span>
          <Link href="/admin/providers" className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white font-bold rounded-xl transition flex items-center gap-1.5">
            <ShieldCheck size={13} /> KYC &amp; Status
          </Link>
          <Link href="/admin/wallet-center" className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white font-bold rounded-xl transition flex items-center gap-1.5">
            <Wallet size={13} /> Wallet &amp; Adjustments
          </Link>
          <Link href="/admin/payouts" className="px-3 py-1.5 bg-purple-600 hover:bg-purple-700 text-white font-bold rounded-xl transition flex items-center gap-1.5">
            <DollarSign size={13} /> Payouts
          </Link>
        </div>
      </div>

      {/* ── Tab Navigation ── */}
      <div className="bg-white rounded-2xl p-2 border border-slate-200 shadow-sm overflow-x-auto">
        <nav className="flex items-center gap-1 min-w-max text-xs font-bold">
          {tabs.map((tab) => {
            const Icon = tab.icon;
            const isActive = activeTab === tab.id;
            return (
              <button type="button" key={tab.id} onClick={() => setActiveTab(tab.id)}
                className={`px-3 py-2 rounded-xl transition flex items-center gap-1.5 whitespace-nowrap ${
                  isActive ? 'bg-indigo-600 text-white shadow-xs' : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'}`}>
                <Icon size={14} /> {tab.label}
              </button>
            );
          })}
        </nav>
      </div>

      {/* ── OVERVIEW ── */}
      {activeTab === 'overview' && (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
          <div className="bg-white p-6 rounded-3xl border border-slate-200 shadow-sm space-y-4">
            <h3 className="text-sm font-bold text-slate-900 uppercase tracking-wider flex items-center gap-2">
              <User size={16} className="text-indigo-600" /> Basic Details
            </h3>
            <div className="space-y-3 text-xs">
              <div className="flex justify-between py-1.5 border-b border-slate-100"><span className="text-slate-400">Full Name</span><span className="font-bold text-slate-900">{provider.name}</span></div>
              <div className="flex justify-between py-1.5 border-b border-slate-100"><span className="text-slate-400">Phone</span><span className="font-bold text-slate-900">{provider.phone || '—'}</span></div>
              <div className="flex justify-between py-1.5 border-b border-slate-100"><span className="text-slate-400">Email</span><span className="font-bold text-slate-900">{provider.email || '—'}</span></div>
              <div className="flex justify-between py-1.5 border-b border-slate-100"><span className="text-slate-400">Service Category</span><span className="font-bold text-slate-900">{provider.serviceCategory}</span></div>
              <div className="flex justify-between py-1.5"><span className="text-slate-400">Experience</span><span className="font-bold text-slate-900">{provider.experience_years != null ? `${provider.experience_years} Years` : '—'}</span></div>
            </div>
          </div>

          <div className="bg-white p-6 rounded-3xl border border-slate-200 shadow-sm space-y-4">
            <h3 className="text-sm font-bold text-slate-900 uppercase tracking-wider flex items-center gap-2">
              <Navigation size={16} className="text-indigo-600" /> Service Location
            </h3>
            {provider.location ? (
              <div className="p-4 bg-indigo-50/50 border border-indigo-100 rounded-2xl text-xs space-y-2">
                <p className="font-bold text-slate-900 flex items-center gap-1.5">
                  <MapPin size={14} className="text-indigo-600" /> {provider.location.addressName || 'No address on record'}
                </p>
                <p className="text-slate-500 font-mono text-[11px]">
                  Lat: {provider.location.latitude ?? '—'}, Lng: {provider.location.longitude ?? '—'}
                </p>
              </div>
            ) : (
              <p className="text-xs text-slate-400 py-6 text-center">No location data available</p>
            )}
          </div>

          <div className="bg-white p-6 rounded-3xl border border-slate-200 shadow-sm space-y-4">
            <h3 className="text-sm font-bold text-slate-900 uppercase tracking-wider flex items-center gap-2">
              <Wallet size={16} className="text-indigo-600" /> Wallet Snapshot
            </h3>
            {provider.wallet ? (
              <div className="space-y-3 text-xs">
                <div className="flex justify-between py-1.5 border-b border-slate-100"><span className="text-slate-400">Balance</span><span className="font-bold text-slate-900">{inr(provider.wallet.balance)}</span></div>
                <div className="flex justify-between py-1.5 border-b border-slate-100"><span className="text-slate-400">Pending Settlements</span><span className="font-bold text-slate-900">{inr(provider.wallet.pendingSettlements)}</span></div>
                <div className="flex justify-between py-1.5"><span className="text-slate-400">COD Collected Today</span><span className="font-bold text-amber-600">{inr(provider.wallet.codCollectedToday)}</span></div>
              </div>
            ) : (
              <p className="text-xs text-slate-400 py-6 text-center">No authoritative wallet source available</p>
            )}
          </div>
        </div>
      )}

      {/* ── PERFORMANCE ── */}
      {activeTab === 'performance' && (
        <div className="space-y-6">
          {provider.performance ? (
            <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
              {[
                { label: 'Total Jobs', value: String(provider.totalJobs), color: 'text-slate-900' },
                { label: 'Completed', value: String(provider.completedJobs), color: 'text-emerald-600' },
                { label: 'Acceptance Rate', value: provider.performance.acceptanceRate ? `${provider.performance.acceptanceRate}%` : '—', color: 'text-indigo-600' },
                { label: 'On-Time Arrival', value: provider.performance.onTimeArrival ? `${provider.performance.onTimeArrival}%` : '—', color: 'text-purple-600' },
              ].map((m) => (
                <div key={m.label} className="bg-white p-5 rounded-2xl border border-slate-200 shadow-sm text-center">
                  <p className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">{m.label}</p>
                  <p className={`text-2xl font-black mt-1 ${m.color}`}>{m.value}</p>
                </div>
              ))}
            </div>
          ) : (
            <div className="bg-white rounded-3xl border border-slate-200 shadow-sm p-12 text-center space-y-3">
              <div className="w-12 h-12 rounded-full bg-indigo-50 text-indigo-600 flex items-center justify-center mx-auto">
                <TrendingUp size={22} />
              </div>
              <h3 className="text-sm font-bold text-slate-900 uppercase tracking-wider">No Performance Source</h3>
              <p className="text-xs text-slate-500 max-w-sm mx-auto">
                Acceptance and response metrics are not yet aggregated from a live upstream. Job counts on record: {provider.totalJobs} total, {provider.completedJobs} completed.
              </p>
            </div>
          )}
        </div>
      )}

      {/* ── BOOKINGS ── */}
      {activeTab === 'bookings' && (
        <div className="bg-white rounded-3xl border border-slate-200 shadow-sm p-6 space-y-4">
          <h3 className="text-sm font-bold text-slate-900 uppercase tracking-wider">Booking History</h3>
          {provider.bookings.length === 0 ? (
            <p className="text-xs text-slate-400 py-10 text-center">No bookings found for this provider</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 text-slate-500 uppercase text-[10px]">
                  <tr>
                    <th className="p-3">Booking ID</th>
                    <th className="p-3">Service</th>
                    <th className="p-3">Customer</th>
                    <th className="p-3">Date</th>
                    <th className="p-3">Amount</th>
                    <th className="p-3">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 font-medium">
                  {provider.bookings.map((b: any) => (
                    <tr key={b.id} className="hover:bg-slate-50/80 transition">
                      <td className="p-3 font-mono font-bold text-indigo-600">{b.id}</td>
                      <td className="p-3 font-bold text-slate-900">{b.service}</td>
                      <td className="p-3">{b.customer}</td>
                      <td className="p-3 text-slate-500">{fmtDate(b.date)}</td>
                      <td className="p-3 font-bold">₹{Number(b.amount).toLocaleString('en-IN')}</td>
                      <td className="p-3"><span className={`px-2 py-0.5 font-bold rounded-full text-[10px] ${String(b.status).toLowerCase() === 'completed' ? 'bg-emerald-100 text-emerald-800' : String(b.status).toLowerCase().includes('cancel') ? 'bg-rose-100 text-rose-800' : 'bg-amber-100 text-amber-800'}`}>{String(b.status || 'UNKNOWN').toUpperCase()}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* ── PAYOUTS ── */}
      {activeTab === 'payouts' && (
        <div className="bg-white rounded-3xl border border-slate-200 shadow-sm p-6 space-y-4">
          <h3 className="text-sm font-bold text-slate-900 uppercase tracking-wider">Payouts</h3>
          {provider.payouts.length === 0 ? (
            <p className="text-xs text-slate-400 py-10 text-center">No payout records available</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 text-slate-500 uppercase text-[10px]">
                  <tr>
                    <th className="p-3">Payout ID</th>
                    <th className="p-3">Amount</th>
                    <th className="p-3">Method</th>
                    <th className="p-3">Date</th>
                    <th className="p-3">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 font-medium">
                  {provider.payouts.map((p: any) => (
                    <tr key={p.id} className="hover:bg-slate-50/80 transition">
                      <td className="p-3 font-mono font-bold text-purple-600">{p.id}</td>
                      <td className="p-3 font-bold text-emerald-600">₹{Number(p.amount).toLocaleString('en-IN')}</td>
                      <td className="p-3 text-slate-500">{p.method}</td>
                      <td className="p-3 text-slate-500">{fmtDate(p.date)}</td>
                      <td className="p-3"><span className="px-2 py-0.5 bg-indigo-100 text-indigo-800 font-bold rounded-full text-[10px]">{String(p.status).toUpperCase()}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* ── WALLET & COD ── */}
      {activeTab === 'wallet' && (
        <div className="bg-white rounded-3xl border border-slate-200 shadow-sm p-6 space-y-4">
          <h3 className="text-sm font-bold text-slate-900 uppercase tracking-wider">Wallet &amp; COD Position</h3>
          {provider.wallet ? (
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div className="p-5 bg-slate-50 rounded-2xl border border-slate-100 text-center">
                <p className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">Current Balance</p>
                <p className="text-2xl font-black text-slate-900 mt-1">{inr(provider.wallet.balance)}</p>
              </div>
              <div className="p-5 bg-slate-50 rounded-2xl border border-slate-100 text-center">
                <p className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">Pending Settlements</p>
                <p className="text-2xl font-black text-indigo-600 mt-1">{inr(provider.wallet.pendingSettlements)}</p>
              </div>
              <div className="p-5 bg-slate-50 rounded-2xl border border-slate-100 text-center">
                <p className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">COD Collected Today</p>
                <p className="text-2xl font-black text-amber-600 mt-1">{inr(provider.wallet.codCollectedToday)}</p>
              </div>
            </div>
          ) : (
            <p className="text-xs text-slate-400 py-10 text-center">No authoritative wallet source available for this provider</p>
          )}
        </div>
      )}

      {/* ── REVIEWS ── */}
      {activeTab === 'reviews' && (
        <div className="bg-white rounded-3xl border border-slate-200 shadow-sm p-6 space-y-4">
          <h3 className="text-sm font-bold text-slate-900 uppercase tracking-wider">Customer Reviews</h3>
          {provider.reviews.length === 0 ? (
            <p className="text-xs text-slate-400 py-10 text-center">No reviews on record</p>
          ) : (
            <div className="space-y-3">
              {provider.reviews.map((r: any, i: number) => (
                <div key={i} className="p-4 bg-slate-50 border border-slate-200 rounded-2xl text-xs space-y-1">
                  <div className="flex items-center justify-between">
                    <span className="flex items-center gap-1 text-amber-600 font-bold">
                      <Star size={12} fill="currentColor" /> {r.rating ?? '—'}
                    </span>
                    <span className="text-slate-400">{fmtDate(r.date)}</span>
                  </div>
                  <p className="font-bold text-slate-900">{r.customer}</p>
                  <p className="text-slate-600">{r.comment || 'No comment provided'}</p>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

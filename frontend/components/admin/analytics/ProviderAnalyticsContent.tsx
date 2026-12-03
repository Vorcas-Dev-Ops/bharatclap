"use client";

import React, { useState, useEffect } from 'react';
import { Activity, Users, Star, TrendingUp } from 'lucide-react';

import { API_URL, apiClient } from '@/config/api';
import { message } from 'antd';
import { authHeaders } from "@/utils/sessionToken";

export default function ProviderAnalyticsContent() {
  const [stats, setStats] = useState({
    activeProviders: 0,
    avgRating: 0,
    topPerformers: 0,
    overallActivity: 'Moderate',
  });
  const [ratingBuckets, setRatingBuckets] = useState({ excellent: 0, good: 0, average: 0, low: 0, unrated: 0 });
  const [totalProviders, setTotalProviders] = useState(0);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetchProviderStats();
  }, []);

  const fetchProviderStats = async () => {
    try {

      const response = await apiClient.get(`${API_URL}/providers`, {
        headers: { ...authHeaders() }
      });
      const data = response.data.data || response.data;
      const providers = Array.isArray(data) ? data : [];

      let activeProviders = 0;
      let totalRating = 0;
      let ratedProviders = 0;
      let topPerformers = 0;
      const buckets = { excellent: 0, good: 0, average: 0, low: 0, unrated: 0 };

      providers.forEach((provider: any) => {
        if (provider.verificationStatus === 'approved' || provider.status === 'active') {
          activeProviders++;
        }
        
        const rating = provider.rating || 0;
        if (rating > 0) {
          totalRating += rating;
          ratedProviders++;
          if (rating >= 4.5) {
            topPerformers++;
            buckets.excellent++;
          } else if (rating >= 4) {
            buckets.good++;
          } else if (rating >= 3) {
            buckets.average++;
          } else {
            buckets.low++;
          }
        } else {
          buckets.unrated++;
        }
      });

      const avgRating = ratedProviders > 0 ? (totalRating / ratedProviders) : 0;
      
      let overallActivity = 'Low';
      if (activeProviders > 10) overallActivity = 'Moderate';
      if (activeProviders > 50) overallActivity = 'High';
      if (activeProviders > 100) overallActivity = 'Very High';

      setStats({
        activeProviders,
        avgRating,
        topPerformers,
        overallActivity,
      });
      setRatingBuckets(buckets);
      setTotalProviders(providers.length);

    } catch (error) {
      console.error('Error fetching provider stats:', error);
      message.error('Failed to load provider analytics');
    } finally {
      setLoading(false);
    }
  };

  const statCards = [
    { label: 'Active Providers', value: loading ? '...' : stats.activeProviders.toString(), icon: Users, color: 'blue' },
    { label: 'Avg. Provider Rating', value: loading ? '...' : stats.avgRating.toFixed(1), icon: Star, color: 'amber' },
    { label: 'Top Performers', value: loading ? '...' : stats.topPerformers.toString(), icon: TrendingUp, color: 'emerald' },
    { label: 'Overall Activity', value: loading ? '...' : stats.overallActivity, icon: Activity, color: 'indigo' },
  ];

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <div>
          <h1 className="text-2xl font-black text-slate-900 tracking-tight">Provider Analytics</h1>
          <p className="text-slate-500 text-sm font-medium mt-1">Insights into provider performance and activity.</p>
        </div>
      </div>

      {/* Stats row */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {statCards.map((stat, i) => (
          <div key={i} className="bg-white p-4 rounded-2xl border border-slate-100 shadow-sm flex flex-col justify-between">
            <div className="flex justify-between items-start mb-2">
              <p className="text-slate-500 text-[10px] font-bold uppercase tracking-wider">{stat.label}</p>
              <stat.icon size={14} className={`text-${stat.color}-500`} />
            </div>
            <h3 className="text-xl font-black text-slate-900">{stat.value}</h3>
          </div>
        ))}
      </div>

      {/* Rating Distribution */}
      <div className="bg-white rounded-2xl border border-slate-100 shadow-sm p-6 space-y-5">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-bold text-slate-900 uppercase tracking-wider">Provider Rating Distribution</h2>
          <span className="text-[11px] font-bold text-slate-400">{totalProviders} providers</span>
        </div>
        {totalProviders === 0 ? (
          <p className="text-xs text-slate-400 py-8 text-center">No provider data available to analyze</p>
        ) : (
          <div className="space-y-4">
            {[
              { label: 'Excellent (4.5\u20135.0)', value: ratingBuckets.excellent, color: 'bg-emerald-500' },
              { label: 'Good (4.0\u20134.4)', value: ratingBuckets.good, color: 'bg-blue-500' },
              { label: 'Average (3.0\u20133.9)', value: ratingBuckets.average, color: 'bg-amber-500' },
              { label: 'Below Average (<3.0)', value: ratingBuckets.low, color: 'bg-rose-500' },
              { label: 'Unrated', value: ratingBuckets.unrated, color: 'bg-slate-300' },
            ].map((bucket) => {
              const pct = totalProviders > 0 ? Math.round((bucket.value / totalProviders) * 100) : 0;
              return (
                <div key={bucket.label}>
                  <div className="flex justify-between items-end mb-1.5">
                    <span className="text-[11px] font-bold text-slate-500 uppercase tracking-wide">{bucket.label}</span>
                    <span className="text-xs font-black text-slate-900">{bucket.value} <span className="text-slate-400 font-bold">({pct}%)</span></span>
                  </div>
                  <div className="h-2 w-full bg-slate-100 rounded-full overflow-hidden">
                    <div className={`h-full ${bucket.color} rounded-full transition-all duration-700`} style={{ width: `${pct}%` }} />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

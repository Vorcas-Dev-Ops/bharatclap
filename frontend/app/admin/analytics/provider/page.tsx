"use client";

import React, { useEffect, useState } from 'react';
import dynamic from 'next/dynamic';
import { useRouter } from 'next/navigation';

const ProviderAnalyticsContent = dynamic(() => import('@/components/admin/analytics/ProviderAnalyticsContent'), { ssr: false });
const ProviderAnalyticsPage = dynamic(() => import('@/components/admin/analytics/ProviderAnalyticsPage'), { ssr: false });
const ProviderResponseAnalytics = dynamic(() => import('@/components/admin/analytics/ProviderResponseAnalytics'), { ssr: false });

type AnalyticsTab = 'overview' | 'performance' | 'response';

const TABS: { key: AnalyticsTab; label: string }[] = [
  { key: 'overview', label: 'Overview' },
  { key: 'performance', label: 'Performance' },
  { key: 'response', label: 'Response Times' },
];

// Consolidated provider analytics: the former /admin/analytics/provider-performance
// and /admin/provider-response-analytics routes now live as tabs here, via ?tab=.
export default function ProviderAnalyticsPageShell() {
  const router = useRouter();
  const [tab, setTab] = useState<AnalyticsTab>('overview');

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const tabParam = (params.get('tab') || '').trim();
    if (TABS.some(t => t.key === tabParam)) setTab(tabParam as AnalyticsTab);
  }, []);

  const navigate = (next: AnalyticsTab) => {
    setTab(next);
    router.replace(next === 'overview' ? '/admin/analytics/provider' : `/admin/analytics/provider?tab=${next}`);
  };

  return (
    <div className="space-y-6">
      {/* Tab bar */}
      <div className="flex items-center gap-2 overflow-x-auto pb-1 text-xs font-semibold text-slate-600">
        {TABS.map(t => (
          <button type="button"
            key={t.key}
            onClick={() => navigate(t.key)}
            className={`px-3 py-1.5 rounded-lg whitespace-nowrap transition ${
              tab === t.key
                ? 'bg-slate-900 text-white'
                : 'bg-white border border-slate-200 hover:bg-slate-50'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {tab === 'overview' && <ProviderAnalyticsContent />}
      {tab === 'performance' && <ProviderAnalyticsPage />}
      {tab === 'response' && <ProviderResponseAnalytics />}
    </div>
  );
}

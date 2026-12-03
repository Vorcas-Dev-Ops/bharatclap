"use client";

import React, { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { REFUNDS_TABS, isRefundsTabKey, type RefundsTabKey } from '@/components/admin/refunds/types';
import RefundsOverview from '@/components/admin/refunds/RefundsOverview';
import PendingRefundsTab from '@/components/admin/refunds/PendingRefundsTab';
import DisputesTab from '@/components/admin/refunds/DisputesTab';
import PoliciesTab from '@/components/admin/refunds/PoliciesTab';
import AuditTab from '@/components/admin/refunds/AuditTab';

// Consolidated refunds suite: the former /admin/refunds/{pending,disputes,
// policies,audit} routes now live as tabs here, addressable via ?tab=.
export default function AdminRefundsPage() {
  const router = useRouter();
  const [tab, setTab] = useState<RefundsTabKey>('overview');

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const tabParam = (params.get('tab') || '').trim();
    if (isRefundsTabKey(tabParam)) setTab(tabParam);
  }, []);

  const navigate = (next: RefundsTabKey) => {
    setTab(next);
    router.replace(next === 'overview' ? '/admin/refunds' : `/admin/refunds?tab=${next}`);
  };

  return (
    <div className="space-y-6">
      {/* Tab bar */}
      <div className="flex items-center gap-2 overflow-x-auto pb-1 text-xs font-semibold text-slate-600">
        {REFUNDS_TABS.map(t => (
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

      {tab === 'overview' && <RefundsOverview onNavigate={navigate} />}
      {tab === 'pending' && <PendingRefundsTab onNavigate={navigate} />}
      {tab === 'disputes' && <DisputesTab onNavigate={navigate} />}
      {tab === 'policies' && <PoliciesTab />}
      {tab === 'audit' && <AuditTab onNavigate={navigate} />}
    </div>
  );
}

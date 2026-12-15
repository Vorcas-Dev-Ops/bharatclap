"use client";

import dynamic from 'next/dynamic';
import ServiceIconsLoader from '@/components/common/ServiceIconsLoader';

const ProviderDashboard = dynamic(
  () => import('@/components/provider/dashboard/ProviderDashboard'),
  {
    loading: () => (
      <div className="flex items-center justify-center min-h-[60vh]">
        <ServiceIconsLoader size={64} />
      </div>
    ),
  }
);

export default function ProviderDashboardPage() {
  return <ProviderDashboard />;
}

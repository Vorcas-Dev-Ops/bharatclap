"use client";

import dynamic from 'next/dynamic';
import ServiceIconsLoader from '@/components/common/ServiceIconsLoader';

// ponytail: lazy-load the heavy dashboard component — admin pages aren't on the critical user path
const DashboardOverview = dynamic(
  () => import('@/components/admin/dashboard/DashboardOverview'),
  {
    loading: () => (
      <div className="flex items-center justify-center min-h-[60vh]">
        <ServiceIconsLoader size={64} />
      </div>
    ),
  }
);

export default function AdminDashboardPage() {
  return <DashboardOverview />;
}

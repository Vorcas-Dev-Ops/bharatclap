"use client";

import dynamic from 'next/dynamic';
import ServiceIconsLoader from '@/components/common/ServiceIconsLoader';

const RecurringPlans = dynamic(
  () => import('@/components/admin/recurring/RecurringPlans'),
  {
    loading: () => (
      <div className="flex items-center justify-center min-h-[60vh]">
        <ServiceIconsLoader size={64} />
      </div>
    ),
  }
);

export default function RecurringAdminPage() {
  return <RecurringPlans />;
}

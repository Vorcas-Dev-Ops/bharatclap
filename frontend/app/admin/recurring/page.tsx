"use client";

import dynamic from 'next/dynamic';

const RecurringPlans = dynamic(
  () => import('@/components/admin/recurring/RecurringPlans'),
  {
    loading: () => (
      <div className="flex items-center justify-center min-h-[60vh]">
        <div className="animate-spin rounded-full h-10 w-10 border-t-2 border-b-2 border-indigo-600" />
      </div>
    ),
  }
);

export default function RecurringAdminPage() {
  return <RecurringPlans />;
}

"use client";

import React from 'react';
import dynamic from 'next/dynamic';
import ServiceIconsLoader from '@/components/common/ServiceIconsLoader';

const RevenueAnalyticsContent = dynamic(
  () => import('@/components/admin/analytics/RevenueAnalyticsContent'),
  {
    loading: () => (
      <div className="h-96 w-full flex items-center justify-center">
        <ServiceIconsLoader size={64} />
      </div>
    ),
    ssr: false,
  }
);

export default function RevenueAnalyticsPage() {
  return <RevenueAnalyticsContent />;
}

"use client";

import React from 'react';
import dynamic from 'next/dynamic';
import ServiceIconsLoader from '@/components/common/ServiceIconsLoader';

const PayoutsContent = dynamic(
  () => import('@/components/admin/payouts/PayoutsContent'),
  {
    loading: () => (
      <div className="h-96 w-full flex items-center justify-center">
        <ServiceIconsLoader size={64} />
      </div>
    ),
  }
);

export default function PayoutsPage() {
    return <PayoutsContent />;
}
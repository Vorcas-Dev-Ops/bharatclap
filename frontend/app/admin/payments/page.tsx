"use client";

import React from 'react';
import dynamic from 'next/dynamic';
import ServiceIconsLoader from '@/components/common/ServiceIconsLoader';

const PaymentsContent = dynamic(
  () => import('@/components/admin/payments/PaymentsContent'),
  {
    loading: () => (
      <div className="h-96 w-full flex items-center justify-center">
        <ServiceIconsLoader size={64} />
      </div>
    ),
  }
);

export default function PaymentsPage() {
    return <PaymentsContent />;
}
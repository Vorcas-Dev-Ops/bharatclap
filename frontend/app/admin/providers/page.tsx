"use client";

import dynamic from 'next/dynamic';
import ServiceIconsLoader from '@/components/common/ServiceIconsLoader';

const ProviderTable = dynamic(
  () => import('@/components/admin/providers/ProviderTable'),
  {
    loading: () => (
      <div className="flex items-center justify-center min-h-[60vh]">
        <ServiceIconsLoader size={64} />
      </div>
    ),
  }
);

export default function ProvidersPage() {
  return <ProviderTable />;
}

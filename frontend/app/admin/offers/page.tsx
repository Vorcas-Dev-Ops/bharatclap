import React from 'react';
import dynamic from 'next/dynamic';
import ServiceIconsLoader from '@/components/common/ServiceIconsLoader';

const OffersManagement = dynamic(
  () => import('../../../components/admin/offers/OffersManagement'),
  {
    loading: () => (
      <div className="h-96 w-full flex items-center justify-center">
        <ServiceIconsLoader size={64} />
      </div>
    ),
  }
);

export default function OffersPage() {
  return <OffersManagement />;
}

"use client";

import dynamic from 'next/dynamic';
import ServiceIconsLoader from '@/components/common/ServiceIconsLoader';

const AdminCodCollectionsPage = dynamic(
  () => import('@/components/admin/finance/AdminCodCollectionsPage'),
  {
    loading: () => (
      <div className="flex items-center justify-center min-h-[400px]">
        <ServiceIconsLoader size={56} />
      </div>
    ),
    ssr: false,
  }
);

export default function Page() {
  return <AdminCodCollectionsPage />;
}

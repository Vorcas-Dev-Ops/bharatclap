"use client";

import dynamic from 'next/dynamic';
import ServiceIconsLoader from '@/components/common/ServiceIconsLoader';

const StarterKitManager = dynamic(
  () => import('@/components/admin/starter-kit/StarterKitManager'),
  {
    loading: () => (
      <div className="flex items-center justify-center min-h-[400px]">
        <ServiceIconsLoader size={56} />
      </div>
    ),
    ssr: false,
  }
);

export default function StarterKitPage() {
  return <StarterKitManager />;
}

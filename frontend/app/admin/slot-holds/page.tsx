"use client";

import dynamic from 'next/dynamic';
import ServiceIconsLoader from '@/components/common/ServiceIconsLoader';

const SlotHoldsPanel = dynamic(
  () => import('@/components/admin/slot-holds/SlotHoldsPanel'),
  {
    loading: () => (
      <div className="flex items-center justify-center min-h-[60vh]">
        <ServiceIconsLoader size={64} />
      </div>
    ),
  }
);

export default function SlotHoldsPage() {
  return <SlotHoldsPanel />;
}

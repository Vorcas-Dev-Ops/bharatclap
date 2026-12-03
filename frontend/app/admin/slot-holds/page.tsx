"use client";

import dynamic from 'next/dynamic';

const SlotHoldsPanel = dynamic(
  () => import('@/components/admin/slot-holds/SlotHoldsPanel'),
  {
    loading: () => (
      <div className="flex items-center justify-center min-h-[60vh]">
        <div className="animate-spin rounded-full h-10 w-10 border-t-2 border-b-2 border-indigo-600" />
      </div>
    ),
  }
);

export default function SlotHoldsPage() {
  return <SlotHoldsPanel />;
}

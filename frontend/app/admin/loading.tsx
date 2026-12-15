import React from 'react';
import ServiceIconsLoader from '@/components/common/ServiceIconsLoader';

export default function AdminLoading() {
  return (
    <div className="w-full min-h-[400px] flex flex-col items-center justify-center gap-3">
      <ServiceIconsLoader size={64} />
      <p className="text-xs font-bold text-gray-400 uppercase tracking-widest animate-pulse">Loading View...</p>
    </div>
  );
}

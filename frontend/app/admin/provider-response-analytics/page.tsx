"use client";

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import ServiceIconsLoader from '@/components/common/ServiceIconsLoader';

export default function ProviderResponseAnalyticsRedirectPage() {
  const router = useRouter();

  useEffect(() => {
    router.replace('/admin/analytics/provider?tab=response');
  }, [router]);

  return (
    <div className="flex items-center justify-center min-h-[400px]">
      <div className="text-center space-y-2">
        <ServiceIconsLoader size={56} className="mx-auto" />
        <p className="text-xs font-bold text-gray-500">Redirecting to Provider Analytics &rarr; Response Times…</p>
      </div>
    </div>
  );
}

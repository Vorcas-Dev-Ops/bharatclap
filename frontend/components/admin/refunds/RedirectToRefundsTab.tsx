"use client";

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import ServiceIconsLoader from '@/components/common/ServiceIconsLoader';

// Replaces the retired /admin/refunds/<sub> routes: keeps old bookmarks and
// deep links alive by forwarding them to the consolidated tabbed page.
export default function RedirectToRefundsTab({ tab }: { tab: string }) {
  const router = useRouter();

  useEffect(() => {
    router.replace(`/admin/refunds?tab=${tab}`);
  }, [router, tab]);

  return (
    <div className="flex items-center justify-center min-h-[400px]">
      <div className="text-center space-y-2">
        <ServiceIconsLoader size={56} className="mx-auto" />
        <p className="text-xs font-bold text-gray-500">Redirecting to Refunds &rarr; {tab}…</p>
      </div>
    </div>
  );
}

"use client";

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';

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
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600 mx-auto"></div>
        <p className="text-xs font-bold text-gray-500">Redirecting to Refunds &rarr; {tab}…</p>
      </div>
    </div>
  );
}

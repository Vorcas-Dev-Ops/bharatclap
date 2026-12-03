"use client";

import { useEffect } from 'react';
import { useParams, useRouter } from 'next/navigation';

// /admin/customers/[id] was an alias rendering the same Customer360Profile as
// /admin/users/[id]; it now just forwards so old links keep working.
export default function CustomerAliasRedirectPage() {
  const router = useRouter();
  const params = useParams();

  useEffect(() => {
    const id = (params?.id as string) || '';
    router.replace(id ? `/admin/users/${id}` : '/admin/users');
  }, [router, params]);

  return (
    <div className="flex items-center justify-center min-h-[400px]">
      <div className="text-center space-y-2">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600 mx-auto"></div>
        <p className="text-xs font-bold text-gray-500">Redirecting to User profile…</p>
      </div>
    </div>
  );
}

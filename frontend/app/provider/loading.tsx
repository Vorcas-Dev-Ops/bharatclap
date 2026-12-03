import React from 'react';
import PageSkeleton from '@/components/common/PageSkeleton';

/**
 * The loading state for this route segment.
 *
 * Next.js shows this while the segment's server work and the first client
 * render are still in flight, so the user never sees a blank page.
 */
export default function Loading() {
  return (
    <div className="mx-auto w-full max-w-6xl px-4 py-8 lg:px-8">
      <PageSkeleton />
    </div>
  );
}

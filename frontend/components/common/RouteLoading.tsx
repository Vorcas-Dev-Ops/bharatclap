import React from 'react';
import PageSkeleton from './PageSkeleton';

/**
 * The route-level loading state.
 *
 * Next.js shows a route's `loading.tsx` while the segment's server work and
 * the first client render are still in flight, so the user never sees a blank
 * page.
 *
 * Seven route segments carried a byte-identical copy of this wrapper. The
 * markup lives here once and each `loading.tsx` re-exports it, so a change to
 * the skeleton reaches every segment instead of one copy of it.
 */
export default function RouteLoading() {
  return (
    <div className="mx-auto w-full max-w-6xl px-4 py-8 lg:px-8">
      <PageSkeleton />
    </div>
  );
}

import React from 'react';

/**
 * The shared route-loading skeleton.
 *
 * Almost every route in the app is a client component that fetches its data
 * after mount, so the first paint of a route is an empty page that fills in
 * a moment later. Without a `loading.tsx` the browser shows nothing at all
 * during that window, which reads as a broken site rather than as loading.
 *
 * The skeleton is announced politely to assistive technology and it is
 * deliberately low-contrast: it is a placeholder, not content.
 */
export default function PageSkeleton({
  rows = 5,
  showTitle = true,
}: {
  rows?: number;
  showTitle?: boolean;
}) {
  return (
    <div
      className="w-full animate-pulse"
      role="status"
      aria-live="polite"
      aria-busy="true"
    >
      <span className="sr-only">Loading…</span>

      {showTitle && (
        <div className="mb-6 space-y-3">
          <div className="h-8 w-56 rounded-xl bg-slate-200/70" />
          <div className="h-3 w-80 max-w-full rounded-lg bg-slate-100" />
        </div>
      )}

      <div className="space-y-3">
        {Array.from({ length: rows }).map((_, index) => (
          <div key={index} className="h-16 rounded-2xl bg-slate-100/80" />
        ))}
      </div>
    </div>
  );
}
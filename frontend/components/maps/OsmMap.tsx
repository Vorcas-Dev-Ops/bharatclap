"use client";

/**
 * The public map component.
 *
 * Leaflet is loaded with `ssr: false` because it reads `window` when it is
 * evaluated, and the pages that draw a map are server-rendered for their
 * first paint. The wrapper keeps that detail in one place so no caller has to
 * remember it.
 */

import dynamic from 'next/dynamic';
import type { OsmMapProps } from './types';

const OsmMapInner = dynamic(() => import('./OsmMapInner'), {
  ssr: false,
  loading: () => (
    <div className="flex h-full w-full items-center justify-center bg-slate-50">
      <span className="text-[10px] font-black uppercase tracking-widest text-slate-400">
        Loading Map…
      </span>
    </div>
  ),
});

export default function OsmMap(props: OsmMapProps) {
  return <OsmMapInner {...props} />;
}

export type { OsmMapProps, OsmMarker, MarkerVisual, MapTone } from './types';
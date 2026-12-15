"use client";

/**
 * The OpenStreetMap map — Leaflet, browser only.
 *
 * This module is loaded with `next/dynamic({ ssr: false })` (see OsmMap.tsx)
 * because Leaflet reads `window` while it is evaluated. Nothing outside this
 * file may import Leaflet: the components that use the map are server-rendered
 * for the first paint and would crash on the server.
 *
 * Why OpenStreetMap and not Google Maps: Google Maps Platform requires billing
 * on the Cloud project behind the key. With billing off the SDK still loads and
 * then renders nothing, with a `BillingNotEnabledMapError` in the console and a
 * blank map on screen. OSM needs no account, no key and no billing.
 */

import { useEffect, useRef } from 'react';
import L from 'leaflet';
import { MapContainer, Marker, Popup, TileLayer, useMap, useMapEvents } from 'react-leaflet';
import type { MapTone, MarkerVisual, OsmMapProps } from './types';

/**
 * The raster tile source. The public OSM tile servers are fine for staging and
 * low traffic, but their usage policy asks any real deployment to use its own
 * tile provider — point NEXT_PUBLIC_MAP_TILE_URL at that when it exists.
 */
const TILE_URL =
  process.env.NEXT_PUBLIC_MAP_TILE_URL || 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';

const ATTRIBUTION =
  '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';

const TONE_CLASS: Record<MapTone, string> = {
  standard: '',
  muted: 'osm-tiles-muted',
  dark: 'osm-tiles-dark',
};

const escapeHtml = (text: string): string =>
  text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

/** Turns a plain description into a Leaflet icon. */
const toDivIcon = (visual: MarkerVisual): L.DivIcon => {
  switch (visual.kind) {
    case 'halo': {
      const size = visual.size ?? 44;
      return L.divIcon({
        className: 'osm-marker',
        html:
          `<div style="width:${size}px;height:${size}px;border-radius:50%;` +
          `background:${visual.color}38;border:1px solid ${visual.color};"></div>`,
        iconSize: [size, size],
        iconAnchor: [size / 2, size / 2],
      });
    }
    case 'cluster': {
      const size = 42;
      return L.divIcon({
        className: 'osm-marker',
        html:
          `<div style="width:${size}px;height:${size}px;border-radius:50%;background:#0f172a;` +
          `border:3px solid #ffffff;color:#ffffff;font:700 16px Arial,Helvetica,sans-serif;` +
          `display:flex;align-items:center;justify-content:center;">${visual.count}</div>`,
        iconSize: [size, size],
        iconAnchor: [size / 2, size / 2],
      });
    }
    case 'chip': {
      const label = visual.label.length > 24 ? `${visual.label.slice(0, 23)}…` : visual.label;
      const width = Math.max(64, Math.round(label.length * 7.4) + 26);
      const height = 30;
      return L.divIcon({
        className: 'osm-marker',
        html:
          `<div style="width:${width}px;height:${height}px;line-height:${height}px;text-align:center;` +
          `border-radius:7px;background:#0f172a;color:#ffffff;font:600 13px Arial,Helvetica,sans-serif;` +
          `white-space:nowrap;overflow:hidden;">${escapeHtml(label)}</div>`,
        iconSize: [width, height],
        // Anchored below the chip so the chip floats above the dot.
        iconAnchor: [width / 2, height + 12],
      });
    }
    case 'pin': {
      const color = visual.color || '#2563eb';
      const size = 28;
      return L.divIcon({
        className: 'osm-marker',
        html:
          `<div style="width:${size}px;height:${size}px;border-radius:50% 50% 50% 0;` +
          `transform:rotate(-45deg);background:${color};border:3px solid #ffffff;` +
          `box-shadow:0 2px 6px rgba(15,23,42,0.35);"></div>`,
        iconSize: [size, size],
        iconAnchor: [size / 2, size],
      });
    }
    case 'dot':
    default: {
      const size = visual.size ?? 14;
      return L.divIcon({
        className: 'osm-marker',
        html:
          `<div style="width:${size}px;height:${size}px;border-radius:50%;background:${visual.color};` +
          `border:3px solid #ffffff;box-shadow:0 1px 3px rgba(15,23,42,0.4);"></div>`,
        iconSize: [size, size],
        iconAnchor: [size / 2, size / 2],
      });
    }
  }
};

/**
 * Pans the map when the caller changes the centre.
 *
 * Only the centre is watched here. A user who drags the map must never be
 * dragged back by the next render, so the centre prop is the only thing that
 * moves the view — and it moves it only when its VALUE changes, not when the
 * parent hands over a new array.
 *
 * The zoom is read through a ref: the caller usually changes the centre and
 * the zoom together (a pin dropped in a different city), and the zoom that
 * belongs to that move is the current one.
 */
const CenterSync = ({ center, zoom }: { center: [number, number]; zoom?: number }) => {
  const map = useMap();
  const previous = useRef<{ lat: number; lng: number } | null>(null);
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;

  useEffect(() => {
    const moved =
      !previous.current ||
      previous.current.lat !== center[0] ||
      previous.current.lng !== center[1];
    if (!moved) return;
    previous.current = { lat: center[0], lng: center[1] };
    map.setView(center, zoomRef.current ?? map.getZoom(), { animate: true });
  }, [map, center[0], center[1]]);

  return null;
};

/**
 * Applies a zoom that the caller changed on purpose.
 *
 * The prop drives the map only when the prop VALUE changes. A zoom the user
 * made with the scroll wheel never reaches the parent, so it is left alone.
 */
const ZoomSync = ({ zoom }: { zoom?: number }) => {
  const map = useMap();
  const previous = useRef(zoom);

  useEffect(() => {
    if (zoom === undefined) return;
    if (previous.current === zoom) return;
    previous.current = zoom;
    map.setZoom(zoom);
  }, [map, zoom]);

  return null;
};

/** Reports every zoom change so the caller can re-cluster its markers. */
const ZoomReporter = ({ onZoomChange }: { onZoomChange?: (zoom: number) => void }) => {
  const map = useMap();

  useEffect(() => {
    if (!onZoomChange) return;
    const handler = () => onZoomChange(map.getZoom());
    map.on('zoomend', handler);
    handler();
    return () => {
      map.off('zoomend', handler);
    };
  }, [map, onZoomChange]);

  return null;
};

/** Hands the raw Leaflet map to the caller for imperative panning. */
const ReadyReporter = ({ onReady }: { onReady?: (map: unknown) => void }) => {
  const map = useMap();

  useEffect(() => {
    onReady?.(map);
  }, [map, onReady]);

  return null;
};

/** Turns a click on the map into a coordinate pick. */
const PickHandler = ({ onPick }: { onPick?: (lat: number, lng: number) => void }) => {
  const map = useMapEvents({
    click: (event) => {
      onPick?.(event.latlng.lat, event.latlng.lng);
    },
  });
  void map;
  return null;
};

export default function OsmMapInner({
  center,
  zoom = 12,
  className = 'h-full w-full',
  markers = [],
  onPick,
  onZoomChange,
  onReady,
  tone = 'standard',
  scrollWheelZoom = true,
  dragging = true,
  zoomControl = true,
  hideAttribution = false,
}: OsmMapProps) {
  const markerRefs = useRef(new Map<string, L.Marker>());
  // A marker is opened once. Re-opening it on every render would fight the
  // operator who closed it on purpose.
  const openedRef = useRef(new Set<string>());

  // A marker that asks to be opened on arrival is opened once the map has
  // settled — the popup needs the marker to be on the map first.
  useEffect(() => {
    const wanted = markers.filter(marker => marker.autoOpen);
    if (wanted.length === 0) return;
    const timer = window.setTimeout(() => {
      for (const marker of wanted) {
        if (openedRef.current.has(marker.id)) continue;
        const instance = markerRefs.current.get(marker.id);
        if (!instance) continue;
        openedRef.current.add(marker.id);
        instance.openPopup();
      }
    }, 60);
    return () => window.clearTimeout(timer);
  }, [markers]);

  return (
    <MapContainer
      center={center}
      zoom={zoom}
      className={className}
      style={{ height: '100%', width: '100%' }}
      scrollWheelZoom={scrollWheelZoom}
      dragging={dragging}
      zoomControl={zoomControl}
      attributionControl={!hideAttribution}
    >
      <TileLayer
        url={TILE_URL}
        attribution={ATTRIBUTION}
        maxZoom={19}
        className={TONE_CLASS[tone]}
      />

      <CenterSync center={center} zoom={zoom} />
      <ZoomSync zoom={zoom} />
      <ZoomReporter onZoomChange={onZoomChange} />
      <ReadyReporter onReady={onReady} />
      {onPick ? <PickHandler onPick={onPick} /> : null}

      {markers.map(marker => (
        <Marker
          key={marker.id}
          position={[marker.lat, marker.lng]}
          icon={toDivIcon(marker.visual ?? { kind: 'dot', color: '#2563eb' })}
          draggable={marker.draggable}
          zIndexOffset={marker.zIndexOffset ?? 0}
          eventHandlers={{
            click: marker.onClick ? () => marker.onClick?.() : undefined,
            dragend: marker.onDragEnd
              ? (event) => {
                  const position = (event.target as L.Marker).getLatLng();
                  marker.onDragEnd?.(position.lat, position.lng);
                }
              : undefined,
          }}
          ref={(instance) => {
            if (instance) markerRefs.current.set(marker.id, instance);
            else markerRefs.current.delete(marker.id);
          }}
        >
          {marker.popup ? <Popup>{marker.popup}</Popup> : null}
        </Marker>
      ))}
    </MapContainer>
  );
}
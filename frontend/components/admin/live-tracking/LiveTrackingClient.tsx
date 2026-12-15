"use client";

import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { GoogleMap, Marker } from '@react-google-maps/api';
import { useGoogleMaps } from '@/components/common/GoogleMapsProvider';
import { apiClient } from '@/config/api';
import { getSocket } from '@/services/socket';
import { Search, Download, AlertCircle, X, Plus, Minus, MapPin } from 'lucide-react';
import { Input, Spin } from 'antd';

type ProviderStatus = 'idle' | 'on_job' | 'offline';

/**
 * Why a busy partner cannot be located. The operator response differs, so the
 * two must never be flattened into one "stale" label:
 *   silent — no position AND no heartbeat; the app is gone.
 *   no_gps — app alive and heartbeating, but the device has no satellite fix.
 */
type StaleReason = 'silent' | 'no_gps';

type FilterKey = 'all' | 'online' | 'on_job' | 'attention' | 'offline';

/** The booking a partner is working right now. */
interface ActiveBooking {
  bookingId: string;
  serviceName: string | null;
  etaMinutes: number | null;
}

interface LiveProvider {
  _id: string;
  provider_id: string;
  /** The REAL position, or null when the partner has no GPS fix. */
  coordinates: [number, number] | null; // [lng, lat]
  /** False when the partner has no GPS fix (no marker is drawn). */
  hasLocation?: boolean;
  heading?: number | null;
  speed?: number | null;
  accuracy?: number | null;
  isOnline: boolean;
  currentStatus: ProviderStatus;
  /**
   * A busy partner who can no longer be located. The job is STILL assigned —
   * this is a visibility flag for the operator, not an offline transition.
   */
  trackingStale?: boolean;
  trackingStaleSince?: string | null;
  /** Null when the server has not classified it (e.g. the socket dropped). */
  trackingStaleReason?: StaleReason | null;
  /** When the position was last refreshed. */
  lastUpdatedAt: string;
  /** When the app last checked in — this is what separates silent from no_gps. */
  lastActiveAt?: string | null;
  providerCode?: string | null;
  /** The service of the live booking, or the partner's registered service. */
  serviceName?: string | null;
  /** The area the partner works in. */
  areaName?: string | null;
  activeBooking?: ActiveBooking | null;
  name: string;
  phone: string;
}

interface LocationChangedPayload {
  provider_id: string;
  coordinates: [number, number];
  heading?: number;
  speed?: number;
  accuracy?: number;
  currentStatus: ProviderStatus;
  lastUpdatedAt: string;
  name?: string;
  phone?: string;
}

interface TrackingStalePayload {
  provider_id: string;
  reason?: StaleReason;
  staleSince?: string | null;
  lastLocationAt?: string | null;
  lastActiveAt?: string | null;
}

interface TrackingRecoveredPayload {
  provider_id: string;
}

interface OfflinePayload {
  provider_id: string;
  lastSeenAt?: string | null;
}

/** The shape of an Axios failure, read without asserting `any`. */
interface FetchFailure {
  response?: { status?: number };
  code?: string;
  message?: string;
}

const asFailure = (err: unknown): FetchFailure =>
  err && typeof err === 'object' ? (err as FetchFailure) : {};

/** Marker states shown in the legend, in the order an operator reads them. */
type MarkerTone = 'online' | 'on_job' | 'no_gps' | 'silent';

const TONE_COLOR: Record<MarkerTone, string> = {
  online: '#16a34a',
  on_job: '#2563eb',
  no_gps: '#b45309',
  silent: '#dc2626',
};

const TONE_LABEL: Record<MarkerTone, string> = {
  online: 'Online',
  on_job: 'On a job',
  no_gps: 'No GPS',
  silent: 'Silent',
};

/**
 * How loudly a tone must shout. When several partners collapse into one
 * cluster bubble, the bubble inherits the loudest tone of the group so an
 * operator never hides a partner that needs attention inside a healthy-looking
 * cluster.
 */
const TONE_SEVERITY: Record<MarkerTone, number> = {
  online: 0,
  on_job: 1,
  no_gps: 2,
  silent: 3,
};

/**
 * Web Mercator world-pixel coordinates at a given zoom level.
 *
 * The map renders a grid of world pixels, so two partners that are close in
 * world pixels are also close ON SCREEN at that zoom — the map centre offset
 * is identical for both and cancels out. Doing the clustering in world-pixel
 * space therefore needs no map instance at all: the result is a pure function
 * of (position, zoom), which keeps it safe to memoise and free of any read
 * of a ref during render.
 */
const worldPixel = (lat: number, lng: number, zoom: number): { x: number; y: number } => {
  const scale = 256 * Math.pow(2, zoom);
  // Web Mercator is undefined at the poles; clamp to the supported band.
  const clampedLat = Math.max(-85.05112878, Math.min(85.05112878, lat));
  const sin = Math.sin((clampedLat * Math.PI) / 180);
  return {
    x: ((lng + 180) / 360) * scale,
    y: (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * scale,
  };
};

/** Where a partner sits on the map, worst state first. */
const toneOf = (p: LiveProvider): MarkerTone | null => {
  if (p.trackingStale) {
    return p.trackingStaleReason === 'silent' ? 'silent' : 'no_gps';
  }
  if (p.currentStatus === 'offline') return null; // no live position to draw
  return p.currentStatus === 'on_job' ? 'on_job' : 'online';
};

const defaultCenter = {
  lat: 12.9716, // Bangalore default
  lng: 77.5946,
};

/**
 * A deliberately muted basemap: pale land, white roads, green parks, no road
 * labels and no POI clutter. The partners are the only thing that must read.
 */
const mapStyles: google.maps.MapTypeStyle[] = [
  { elementType: 'geometry', stylers: [{ color: '#e9eef2' }] },
  { elementType: 'labels.text.fill', stylers: [{ color: '#64748b' }] },
  { elementType: 'labels.text.stroke', stylers: [{ color: '#ffffff' }] },
  { featureType: 'poi', stylers: [{ visibility: 'off' }] },
  { featureType: 'poi.park', elementType: 'geometry', stylers: [{ color: '#dcecd9' }] },
  { featureType: 'road', elementType: 'geometry', stylers: [{ color: '#ffffff' }] },
  { featureType: 'road', elementType: 'labels', stylers: [{ visibility: 'off' }] },
  { featureType: 'road.arterial', elementType: 'geometry', stylers: [{ color: '#ffffff' }] },
  { featureType: 'road.local', elementType: 'geometry', stylers: [{ color: '#f7f9fa' }] },
  { featureType: 'road.highway', elementType: 'geometry', stylers: [{ color: '#ffffff' }] },
  { featureType: 'transit', stylers: [{ visibility: 'off' }] },
  { featureType: 'water', elementType: 'geometry', stylers: [{ color: '#d7e3ec' }] },
  { featureType: 'administrative', elementType: 'geometry.stroke', stylers: [{ color: '#cdd7e0' }] },
];

const mapOptions: google.maps.MapOptions = {
  disableDefaultUI: true,
  zoomControl: false,
  streetViewControl: false,
  mapTypeControl: false,
  fullscreenControl: false,
  clickableIcons: false,
  styles: mapStyles,
};

/** "2 s ago", "38 min ago", "2 h ago". */
const relTime = (iso?: string | null): string => {
  if (!iso) return 'never';
  const at = new Date(iso).getTime();
  if (!Number.isFinite(at)) return '—';
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (seconds < 5) return 'just now';
  if (seconds < 60) return `${seconds} s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.round(hours / 24)} d ago`;
};

/** Whole minutes since a timestamp — used for "Nothing received for 6 min". */
const minutesSince = (iso?: string | null): number | null => {
  if (!iso) return null;
  const at = new Date(iso).getTime();
  if (!Number.isFinite(at)) return null;
  return Math.max(0, Math.round((Date.now() - at) / 60000));
};

/**
 * The phone is masked on screen. The full number is still used for the
 * "Call provider" tel: link, which is the whole point of the button.
 */
const maskPhone = (raw?: string | null): string => {
  const digits = (raw || '').replace(/\D/g, '');
  if (digits.length < 6) return raw || '—';
  const national = digits.slice(-10);
  const prefix = digits.length > 10 ? `+${digits.slice(0, digits.length - 10)} ` : '';
  return `${prefix}${national.slice(0, 2)}•• ••••${national.slice(-3)}`;
};

const csvCell = (value: string | number | null | undefined): string => {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

const escapeXml = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** A solid dot with a white ring — the partner marker. */
const dotIcon = (color: string, diameter: number): google.maps.Symbol => ({
  path: google.maps.SymbolPath.CIRCLE,
  scale: diameter / 2,
  fillColor: color,
  fillOpacity: 1,
  strokeColor: '#ffffff',
  strokeWeight: 3,
});

/** A soft halo behind the selected partner's dot. */
const haloIcon = (color: string, diameter: number): google.maps.Symbol => ({
  path: google.maps.SymbolPath.CIRCLE,
  scale: diameter / 2,
  fillColor: color,
  fillOpacity: 0.22,
  strokeColor: color,
  strokeWeight: 1,
});

/** A dark pill carrying the partner's name, sitting above the marker. */
const nameChipIcon = (name: string): google.maps.Icon => {
  const label = name.length > 24 ? `${name.slice(0, 23)}…` : name;
  const width = Math.max(64, Math.round(label.length * 7.4) + 26);
  const height = 30;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">` +
    `<rect x="0" y="0" width="${width}" height="${height}" rx="7" fill="#0f172a"/>` +
    `<text x="${width / 2}" y="${height / 2 + 5}" font-family="Arial, Helvetica, sans-serif" ` +
    `font-size="13" font-weight="600" fill="#ffffff" text-anchor="middle">${escapeXml(label)}</text>` +
    `</svg>`;
  return {
    url: `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`,
    scaledSize: new google.maps.Size(width, height),
    // Anchor below the chip so the chip floats above the dot.
    anchor: new google.maps.Point(width / 2, height + 12),
  };
};

/** A dark circle carrying the number of partners grouped at this spot. */
const clusterIcon = (count: number): google.maps.Icon => {
  const size = 42;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}">` +
    `<circle cx="${size / 2}" cy="${size / 2}" r="${size / 2 - 2}" fill="#0f172a" stroke="#ffffff" stroke-width="3"/>` +
    `<text x="${size / 2}" y="${size / 2 + 6}" font-family="Arial, Helvetica, sans-serif" ` +
    `font-size="16" font-weight="700" fill="#ffffff" text-anchor="middle">${count}</text>` +
    `</svg>`;
  return {
    url: `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`,
    scaledSize: new google.maps.Size(size, size),
    anchor: new google.maps.Point(size / 2, size / 2),
  };
};

/** One dot or one cluster on the map. */
interface MapCluster {
  key: string;
  position: { lat: number; lng: number };
  count: number;
  tone: MarkerTone;
  providers: LiveProvider[];
}

const StatPill = ({
  tone,
  children,
}: {
  tone: 'green' | 'blue' | 'amber';
  children: React.ReactNode;
}) => {
  const classes =
    tone === 'green'
      ? 'bg-emerald-50 text-emerald-700'
      : tone === 'blue'
        ? 'bg-blue-50 text-blue-700'
        : 'bg-orange-50 text-orange-700';
  return (
    <span className={`inline-flex items-center rounded-full px-3 py-1.5 text-xs font-bold ${classes}`}>
      {children}
    </span>
  );
};

const DetailField = ({ label, value }: { label: string; value: string }) => (
  <div className="min-w-0">
    <div className="text-[11px] font-medium text-slate-400">{label}</div>
    <div className="truncate text-[13px] font-semibold text-slate-800">{value}</div>
  </div>
);

export default function LiveTrackingClient() {
  const { isLoaded, loadError } = useGoogleMaps();
  const [providers, setProviders] = useState<LiveProvider[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<FilterKey>('all');
  const [selectedProvider, setSelectedProvider] = useState<LiveProvider | null>(null);
  // 0 means "the first fetch has not landed yet".
  const [lastRefreshedAt, setLastRefreshedAt] = useState<number>(0);
  const [now, setNow] = useState<number>(0);
  const [zoom, setZoom] = useState<number>(12);
  const mapRef = useRef<google.maps.Map | null>(null);
  const zoomListenerRef = useRef<google.maps.MapsEventListener | null>(null);
  // Guards against writing state after the page has been torn down.
  const mountedRef = useRef(true);

  /**
   * Loads the live partner positions.
   *
   * The state is written from the promise callbacks rather than from the
   * effect body: an effect that synchronously writes state forces a second
   * render pass before anything has been fetched. A transient outage is
   * retried with an exponential backoff, and the attempt is abandoned as soon
   * as the failure is not something a retry can fix.
   */
  const fetchLiveProviders = useCallback(() => {
    const maxAttempts = 4;

    const attempt = (attemptNumber: number): void => {
      apiClient
        .get('/providers/admin/live-providers')
        .then(response => {
          if (!mountedRef.current) return;
          setProviders(response.data || []);
          setLastRefreshedAt(Date.now());
          setNow(Date.now());
          setLoading(false);
        })
        .catch((err: unknown) => {
          if (!mountedRef.current) return;
          const failure = asFailure(err);
          const status = failure.response?.status;
          const isTransient =
            status === 504 ||
            status === 503 ||
            failure.code === 'ECONNABORTED' ||
            failure.code === 'ERR_NETWORK';

          if (!isTransient || attemptNumber >= maxAttempts) {
            // ponytail: log message instead of throwing raw AxiosError to prevent Next.js dev overlay on transient outage
            console.warn(
              '[LiveTracking] Failed to load live provider coordinates:',
              failure.message || err
            );
            setLoading(false);
            return;
          }

          const delay = Math.pow(2, attemptNumber - 1) * 1000;
          console.warn(
            `[LiveTracking] Service unavailable (attempt ${attemptNumber}/${maxAttempts}). Retrying in ${delay / 1000}s...`
          );
          window.setTimeout(() => attempt(attemptNumber + 1), delay);
        });
    };

    attempt(1);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    fetchLiveProviders();

    // Set up Socket.IO tracking listener
    const socket = getSocket();
    socket.connect();
    socket.emit('join_room', { room: 'admin:tracking' });

    socket.on('provider_location_changed', (data: LocationChangedPayload) => {
      setProviders(prev => {
        const index = prev.findIndex(p => p.provider_id === data.provider_id);
        if (index > -1) {
          const updated = [...prev];
          updated[index] = {
            ...updated[index],
            coordinates: data.coordinates,
            hasLocation: true,
            heading: data.heading ?? null,
            speed: data.speed ?? null,
            accuracy: data.accuracy ?? null,
            isOnline: data.currentStatus !== 'offline',
            currentStatus: data.currentStatus,
            // A fresh fix proves the partner can see itself again.
            trackingStale: false,
            trackingStaleSince: null,
            trackingStaleReason: null,
            lastUpdatedAt: data.lastUpdatedAt,
          };
          return updated;
        }
        return [
          ...prev,
          {
            _id: data.provider_id,
            provider_id: data.provider_id,
            coordinates: data.coordinates,
            hasLocation: true,
            heading: data.heading ?? null,
            speed: data.speed ?? null,
            accuracy: data.accuracy ?? null,
            isOnline: data.currentStatus !== 'offline',
            currentStatus: data.currentStatus,
            trackingStale: false,
            trackingStaleSince: null,
            trackingStaleReason: null,
            lastUpdatedAt: data.lastUpdatedAt,
            name: data.name || 'Partner',
            phone: data.phone || '',
          },
        ];
      });
    });

    // A partner that drops off the socket is NOT removed from the list — the
    // operator still needs to see that they went offline and when.
    socket.on('provider_offline', (data: OfflinePayload) => {
      setProviders(prev =>
        prev.map(p =>
          p.provider_id === data.provider_id
            ? {
                ...p,
                isOnline: false,
                currentStatus: 'offline',
                lastActiveAt: data.lastSeenAt ?? p.lastActiveAt ?? null,
              }
            : p
        )
      );
    });

    // A busy partner can no longer be located. The job stays assigned and the
    // marker stays on the map — only the Stale flag is raised so an operator
    // can act. `reason` says whether the app is gone or merely has no GPS fix.
    socket.on('provider_tracking_stale', (data: TrackingStalePayload) => {
      setProviders(prev =>
        prev.map(p =>
          p.provider_id === data.provider_id
            ? {
                ...p,
                trackingStale: true,
                trackingStaleSince: data.staleSince ?? p.trackingStaleSince ?? null,
                trackingStaleReason: data.reason ?? p.trackingStaleReason ?? null,
                lastUpdatedAt: data.lastLocationAt ?? p.lastUpdatedAt,
                lastActiveAt: data.lastActiveAt ?? p.lastActiveAt ?? null,
              }
            : p
        )
      );
    });

    // The partner is locatable again (a real fix arrived, or the job ended).
    socket.on('provider_tracking_recovered', (data: TrackingRecoveredPayload) => {
      setProviders(prev =>
        prev.map(p =>
          p.provider_id === data.provider_id
            ? {
                ...p,
                trackingStale: false,
                trackingStaleSince: null,
                trackingStaleReason: null,
              }
            : p
        )
      );
    });

    // Local staleness — mirrors the server rule so the map is correct even if
    // the socket drops. A BUSY partner must never be flipped to offline here:
    // they still hold the job, and hiding them would defeat the Stale alert.
    const localStaleChecker = setInterval(() => {
      const staleCutoff = Date.now() - 180000; // 3 minutes
      const idleOfflineCutoff = Date.now() - 90000; // 90 seconds
      setProviders(prev => {
        return prev.map(p => {
          if (!p.isOnline) return p;
          const last = new Date(p.lastUpdatedAt).getTime();

          // On a job: raise Stale, keep the marker and the assignment.
          // The client cannot tell 'silent' from 'no_gps' — it never sees
          // heartbeats — so it must not invent a reason. The server sweep owns
          // the classification and will overwrite this when it runs.
          if (p.currentStatus === 'on_job') {
            if (last <= staleCutoff) {
              return {
                ...p,
                trackingStale: true,
                trackingStaleSince: p.trackingStaleSince ?? new Date().toISOString(),
              };
            }
            return p;
          }

          // Idle: the server sweep owns the offline transition; this is only a
          // fallback for when the socket has dropped.
          if (last <= idleOfflineCutoff) {
            return { ...p, isOnline: false, currentStatus: 'offline' };
          }
          return p;
        });
      });
    }, 15000);

    return () => {
      mountedRef.current = false;
      socket.off('provider_location_changed');
      socket.off('provider_offline');
      socket.off('provider_tracking_stale');
      socket.off('provider_tracking_recovered');
      clearInterval(localStaleChecker);
      if (zoomListenerRef.current) {
        zoomListenerRef.current.remove();
        zoomListenerRef.current = null;
      }
    };
  }, [fetchLiveProviders]);

  // Keeps the "Updated N seconds ago" label honest without re-fetching.
  useEffect(() => {
    const ticker = setInterval(() => setNow(Date.now()), 10000);
    return () => clearInterval(ticker);
  }, []);

  const onMapLoad = useCallback((map: google.maps.Map) => {
    mapRef.current = map;
    setZoom(map.getZoom() ?? 12);
    zoomListenerRef.current = map.addListener('zoom_changed', () => {
      setZoom(map.getZoom() ?? 12);
    });
  }, []);

  const handleProviderSelect = useCallback((provider: LiveProvider) => {
    setSelectedProvider(provider);
    // A partner without a GPS fix has no position to pan to.
    const map = mapRef.current;
    if (map && provider.coordinates) {
      map.panTo({ lat: provider.coordinates[1], lng: provider.coordinates[0] });
      map.setZoom(15);
    }
  }, []);

  // ── Counts ──────────────────────────────────────────────────────────────
  const stats = useMemo(() => {
    const online = providers.filter(p => p.currentStatus !== 'offline');
    const silent = providers.filter(
      p => p.trackingStale && p.trackingStaleReason === 'silent'
    );
    const noGps = providers.filter(p => p.trackingStale && p.trackingStaleReason === 'no_gps');
    return {
      total: providers.length,
      online: online.length,
      onJob: providers.filter(p => p.currentStatus === 'on_job').length,
      offline: providers.filter(p => p.currentStatus === 'offline').length,
      silent: silent.length,
      noGps: noGps.length,
      attention: silent.length + noGps.length,
    };
  }, [providers]);

  // ── Filtering ───────────────────────────────────────────────────────────
  const filteredProviders = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return providers.filter(p => {
      const matchesFilter =
        statusFilter === 'all'
          ? true
          : statusFilter === 'online'
            ? p.currentStatus !== 'offline'
            : statusFilter === 'on_job'
              ? p.currentStatus === 'on_job'
              : statusFilter === 'attention'
                ? p.trackingStale === true
                : p.currentStatus === 'offline';
      if (!matchesFilter) return false;
      if (!query) return true;
      return (
        p.name.toLowerCase().includes(query) ||
        p.phone.includes(query) ||
        (p.providerCode || '').toLowerCase().includes(query) ||
        (p.activeBooking?.bookingId || '').toLowerCase().includes(query) ||
        (p.serviceName || '').toLowerCase().includes(query)
      );
    });
  }, [providers, searchQuery, statusFilter]);

  // ── Clustering ──────────────────────────────────────────────────────────
  // Partners that sit within ~50 screen pixels of each other collapse into
  // one counted bubble. The grouping is recomputed whenever the zoom
  // changes, because that is what changes the distance between two partners.
  const clusters = useMemo<MapCluster[]>(() => {
    interface Projected {
      provider: LiveProvider;
      position: { lat: number; lng: number };
      tone: MarkerTone;
      x: number;
      y: number;
    }

    const projected: Projected[] = [];
    for (const p of filteredProviders) {
      const tone = toneOf(p);
      if (!tone || !p.coordinates) continue;
      const position = { lat: p.coordinates[1], lng: p.coordinates[0] };
      const point = worldPixel(position.lat, position.lng, zoom);
      projected.push({ provider: p, position, tone, x: point.x, y: point.y });
    }

    // The tighter the zoom, the closer two partners are on screen, so the
    // bubble that groups them can be smaller.
    const radius = zoom >= 15 ? 44 : zoom >= 13 ? 52 : 60;
    const taken = new Array(projected.length).fill(false);
    const result: MapCluster[] = [];

    projected.forEach((seed, index) => {
      if (taken[index]) return;
      taken[index] = true;
      const members = [seed];
      for (let j = index + 1; j < projected.length; j++) {
        if (taken[j]) continue;
        const dx = seed.x - projected[j].x;
        const dy = seed.y - projected[j].y;
        if (Math.sqrt(dx * dx + dy * dy) <= radius) {
          taken[j] = true;
          members.push(projected[j]);
        }
      }

      const lat = members.reduce((sum, m) => sum + m.position.lat, 0) / members.length;
      const lng = members.reduce((sum, m) => sum + m.position.lng, 0) / members.length;

      // A cluster wears the loudest tone it contains.
      const tone = members.reduce(
        (worst, m) => (TONE_SEVERITY[m.tone] > TONE_SEVERITY[worst] ? m.tone : worst),
        seed.tone
      );

      result.push({
        key:
          members.length === 1
            ? `p:${members[0].provider.provider_id}`
            : `c:${members.map(m => m.provider.provider_id).sort().join(',')}`,
        position: { lat, lng },
        count: members.length,
        tone,
        providers: members.map(m => m.provider),
      });
    });

    return result;
  }, [filteredProviders, zoom]);

  const selectedTone = selectedProvider ? toneOf(selectedProvider) : null;
  const selectedPosition =
    selectedProvider && selectedProvider.coordinates
      ? { lat: selectedProvider.coordinates[1], lng: selectedProvider.coordinates[0] }
      : null;

  // ── Export ──────────────────────────────────────────────────────────────
  const exportPositions = useCallback(() => {
    const header = [
      'Name',
      'Partner code',
      'Status',
      'Service',
      'Area',
      'Booking',
      'Latitude',
      'Longitude',
      'Last position',
      'Last heartbeat',
    ];
    const rows = filteredProviders.map(p => [
      p.name,
      p.providerCode || '',
      selectedToneLabel(p),
      p.serviceName || '',
      p.areaName || '',
      p.activeBooking?.bookingId || '',
      p.coordinates ? p.coordinates[1].toFixed(6) : '',
      p.coordinates ? p.coordinates[0].toFixed(6) : '',
      p.lastUpdatedAt || '',
      p.lastActiveAt || '',
    ]);
    const csv = [header, ...rows].map(row => row.map(csvCell).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `provider-positions-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }, [filteredProviders]);

  if (loadError) {
    return (
      <div className="p-8 flex items-center justify-center bg-slate-50 rounded-[2rem] border border-red-100 min-h-[400px]">
        <div className="text-center space-y-3">
          <AlertCircle className="w-12 h-12 text-red-500 mx-auto" />
          <h3 className="text-lg font-black text-slate-800">Map Loading Failed</h3>
          <p className="text-sm font-bold text-slate-400">Please check your Google Maps API configuration.</p>
        </div>
      </div>
    );
  }

  const refreshAge = lastRefreshedAt === 0 ? 0 : Math.max(0, Math.round((now - lastRefreshedAt) / 1000));
  const refreshLabel =
    lastRefreshedAt === 0
      ? 'connecting…'
      : refreshAge < 5
        ? 'just now'
        : refreshAge < 60
          ? `${refreshAge} seconds ago`
          : `${Math.round(refreshAge / 60)} minutes ago`;

  return (
    <div className="flex h-[calc(100vh-5rem)] min-h-[600px] flex-col">
      {/* ── Page header ─────────────────────────────────────────────── */}
      <header className="flex flex-wrap items-center justify-between gap-3 pb-3">
        <div className="flex items-baseline gap-3">
          <h1 className="text-[22px] font-extrabold tracking-tight text-slate-900">
            Live provider map
          </h1>
          <span className="text-xs font-medium text-slate-400">Updated {refreshLabel}</span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <StatPill tone="green">{stats.online} online</StatPill>
          <StatPill tone="blue">{stats.onJob} on a job</StatPill>
          <StatPill tone="amber">{stats.attention} need attention</StatPill>
          <button
            type="button"
            onClick={exportPositions}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-bold text-slate-700 transition-colors hover:bg-slate-50"
          >
            <Download className="h-3.5 w-3.5" />
            Export positions
          </button>
        </div>
      </header>

      {/* ── Attention banners ───────────────────────────────────────── */}
      {stats.attention > 0 && (
        <div className="mb-3 space-y-2">
          {stats.silent > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3">
              <p className="text-[13px] font-semibold text-rose-800">
                {stats.silent} partner{stats.silent === 1 ? '' : 's'} on a job sent no location and no
                heartbeat for over 3 minutes. The app appears to be offline.
              </p>
              <button
                type="button"
                onClick={() => setStatusFilter('attention')}
                className="text-[13px] font-bold text-blue-600 underline underline-offset-2 hover:text-blue-700"
              >
                Review them
              </button>
            </div>
          )}
          {stats.noGps > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3">
              <p className="text-[13px] font-semibold text-amber-800">
                {stats.noGps} partner{stats.noGps === 1 ? '' : 's'} on a job have sent no GPS position for
                over 3 minutes. Their app is still connected.
              </p>
              <button
                type="button"
                onClick={() => setStatusFilter('attention')}
                className="text-[13px] font-bold text-blue-600 underline underline-offset-2 hover:text-blue-700"
              >
                Review them
              </button>
            </div>
          )}
        </div>
      )}

      {/* ── Workspace ───────────────────────────────────────────────── */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm lg:flex-row">
        {/* Partner rail */}
        <aside className="flex w-full shrink-0 flex-col border-b border-slate-200 lg:w-[360px] lg:border-b-0 lg:border-r">
          <div className="space-y-3 border-b border-slate-100 p-4">
            <Input
              placeholder="Search provider, phone or booking"
              prefix={<Search className="h-4 w-4 text-slate-400" />}
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              className="h-10 rounded-xl border-slate-200 font-medium"
              allowClear
            />

            <div className="flex flex-wrap gap-2">
              {(
                [
                  { key: 'all', label: `All ${stats.total}` },
                  { key: 'online', label: `Online ${stats.online}` },
                  { key: 'on_job', label: `On a job ${stats.onJob}` },
                  { key: 'attention', label: `Attention ${stats.attention}` },
                  { key: 'offline', label: `Offline ${stats.offline}` },
                ] as { key: FilterKey; label: string }[]
              ).map(chip => {
                const active = statusFilter === chip.key;
                return (
                  <button
                    key={chip.key}
                    type="button"
                    onClick={() => setStatusFilter(chip.key)}
                    className={`rounded-full border px-3 py-1.5 text-xs font-bold transition-colors ${
                      active
                        ? 'border-slate-900 bg-slate-900 text-white'
                        : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    {chip.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto">
            {loading ? (
              <div className="py-10 text-center">
                <Spin />
              </div>
            ) : filteredProviders.length === 0 ? (
              <div className="flex flex-col items-center gap-2 px-6 py-12 text-center">
                <MapPin className="h-7 w-7 text-slate-300" />
                <p className="text-xs font-semibold text-slate-400">No partners match these filters</p>
              </div>
            ) : (
              filteredProviders.map(p => {
                const tone = toneOf(p);
                const accent = tone ? TONE_COLOR[tone] : '#94a3b8';
                const selected = selectedProvider?.provider_id === p.provider_id;
                return (
                  <button
                    key={p.provider_id}
                    type="button"
                    onClick={() => handleProviderSelect(p)}
                    className={`block w-full border-b border-l-4 border-slate-100 px-4 py-3 text-left transition-colors hover:bg-slate-50 ${
                      selected ? 'bg-slate-50' : 'bg-white'
                    }`}
                    style={{ borderLeftColor: accent }}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <span className="truncate text-sm font-bold text-slate-900">{p.name}</span>
                      <span
                        className="shrink-0 text-xs font-bold"
                        style={{ color: accent }}
                      >
                        {selectedToneLabel(p)}
                      </span>
                    </div>

                    {(p.serviceName || p.areaName) && (
                      <div className="mt-0.5 truncate text-xs text-slate-500">
                        {[p.serviceName, p.areaName].filter(Boolean).join(' · ')}
                      </div>
                    )}

                    <div className="mt-0.5 truncate text-xs text-slate-400">
                      {partnerActivityLine(p)}
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </aside>

        {/* Map */}
        <div className="relative min-h-[320px] flex-1">
          {!isLoaded ? (
            <div className="flex h-full items-center justify-center">
              <Spin size="large" />
            </div>
          ) : (
            <GoogleMap
              mapContainerStyle={{ width: '100%', height: '100%' }}
              center={defaultCenter}
              zoom={12}
              onLoad={onMapLoad}
              options={mapOptions}
            >
              {clusters.map(cluster =>
                cluster.count === 1 ? (
                  <Marker
                    key={cluster.key}
                    position={cluster.position}
                    icon={dotIcon(TONE_COLOR[cluster.tone], 14)}
                    onClick={() => handleProviderSelect(cluster.providers[0])}
                  />
                ) : (
                  <Marker
                    key={cluster.key}
                    position={cluster.position}
                    icon={clusterIcon(cluster.count)}
                    onClick={() => {
                      const map = mapRef.current;
                      if (map) map.setZoom(Math.min(18, zoom + 2));
                    }}
                  />
                )
              )}

              {selectedProvider && selectedPosition && selectedTone && (
                <>
                  <Marker
                    position={selectedPosition}
                    icon={haloIcon(TONE_COLOR[selectedTone], 44)}
                    clickable={false}
                  />
                  <Marker
                    position={selectedPosition}
                    icon={dotIcon(TONE_COLOR[selectedTone], 22)}
                    clickable={false}
                  />
                  <Marker
                    position={selectedPosition}
                    icon={nameChipIcon(selectedProvider.name)}
                    clickable={false}
                  />
                </>
              )}
            </GoogleMap>
          )}

          {/* Legend */}
          <div className="pointer-events-none absolute bottom-4 left-4 flex items-center gap-4 rounded-xl border border-slate-200 bg-white/95 px-4 py-2.5 shadow-sm">
            {(Object.keys(TONE_LABEL) as MarkerTone[]).map(tone => (
              <span key={tone} className="flex items-center gap-1.5 text-xs font-semibold text-slate-700">
                <span
                  className="h-2.5 w-2.5 rounded-full ring-2 ring-white"
                  style={{ backgroundColor: TONE_COLOR[tone] }}
                />
                {TONE_LABEL[tone]}
              </span>
            ))}
          </div>

          {/* Zoom controls */}
          <div className="absolute bottom-4 right-4 flex flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
            <button
              type="button"
              aria-label="Zoom in"
              onClick={() => mapRef.current?.setZoom(Math.min(20, (mapRef.current?.getZoom() ?? 12) + 1))}
              className="flex h-10 w-10 items-center justify-center text-slate-600 transition-colors hover:bg-slate-50"
            >
              <Plus className="h-4 w-4" />
            </button>
            <div className="h-px bg-slate-200" />
            <button
              type="button"
              aria-label="Zoom out"
              onClick={() => mapRef.current?.setZoom(Math.max(2, (mapRef.current?.getZoom() ?? 12) - 1))}
              className="flex h-10 w-10 items-center justify-center text-slate-600 transition-colors hover:bg-slate-50"
            >
              <Minus className="h-4 w-4" />
            </button>
          </div>

          {/* Selected partner card */}
          {selectedProvider && (
            <div className="absolute right-4 top-4 w-[300px] rounded-2xl border border-slate-200 bg-white p-4 shadow-[0_12px_40px_rgba(15,23,42,0.14)] sm:w-[320px]">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <h3 className="truncate text-[15px] font-bold text-slate-900">
                    {selectedProvider.name}
                  </h3>
                  <p className="mt-0.5 text-xs text-slate-400">{maskPhone(selectedProvider.phone)}</p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <span
                    className="rounded-full px-2.5 py-1 text-[11px] font-bold"
                    style={{
                      backgroundColor: selectedTone
                        ? `${TONE_COLOR[selectedTone]}14`
                        : '#f1f5f9',
                      color: selectedTone ? TONE_COLOR[selectedTone] : '#64748b',
                    }}
                  >
                    {selectedToneLabel(selectedProvider)}
                  </span>
                  <button
                    type="button"
                    aria-label="Close"
                    onClick={() => setSelectedProvider(null)}
                    className="rounded-md p-1 text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-600"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
              </div>

              <div className="mt-4 grid grid-cols-2 gap-x-4 gap-y-3">
                <DetailField
                  label="Booking"
                  value={selectedProvider.activeBooking?.bookingId || '—'}
                />
                <DetailField label="Service" value={selectedProvider.serviceName || '—'} />
                <DetailField
                  label="Accuracy"
                  value={
                    selectedProvider.accuracy != null
                      ? `${Math.round(selectedProvider.accuracy)} m`
                      : '—'
                  }
                />
                <DetailField
                  label="Speed"
                  value={
                    selectedProvider.speed != null
                      ? `${Math.round(selectedProvider.speed * 3.6)} km/h`
                      : '—'
                  }
                />
                <DetailField label="Last update" value={relTime(selectedProvider.lastUpdatedAt)} />
                <DetailField
                  label="Arrives"
                  value={
                    selectedProvider.activeBooking?.etaMinutes != null
                      ? `About ${selectedProvider.activeBooking.etaMinutes} min`
                      : '—'
                  }
                />
              </div>

              <div className="mt-4 flex gap-2">
                {selectedProvider.activeBooking ? (
                  <a
                    href={`/admin/bookings/${selectedProvider.activeBooking.bookingId}`}
                    className="flex-1 rounded-xl bg-blue-600 px-3 py-2.5 text-center text-[13px] font-bold text-white transition-colors hover:bg-blue-700"
                  >
                    Open booking
                  </a>
                ) : (
                  <span className="flex-1 cursor-not-allowed rounded-xl bg-slate-100 px-3 py-2.5 text-center text-[13px] font-bold text-slate-400">
                    No live booking
                  </span>
                )}
                <a
                  href={`tel:${selectedProvider.phone}`}
                  className="flex-1 rounded-xl border border-slate-300 px-3 py-2.5 text-center text-[13px] font-bold text-slate-700 transition-colors hover:bg-slate-50"
                >
                  Call provider
                </a>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** The right-hand status text in the partner rail. */
function selectedToneLabel(p: LiveProvider): string {
  if (p.trackingStale) {
    if (p.trackingStaleReason === 'silent') return 'Silent · on a job';
    if (p.trackingStaleReason === 'no_gps') return 'No GPS · on a job';
    return 'Stale · on a job';
  }
  if (p.currentStatus === 'offline') return 'Offline';
  return p.currentStatus === 'on_job' ? 'On a job' : 'Online';
}

/**
 * The third line of a rail row: what we last heard from this partner.
 *
 * The three states are genuinely different facts and must not be flattened:
 *   silent — nothing at all has arrived.
 *   no_gps — the app is alive but has no position.
 *   online — the position is current.
 */
function partnerActivityLine(p: LiveProvider): string {
  if (p.trackingStaleReason === 'silent') {
    const minutes = minutesSince(p.lastActiveAt ?? p.trackingStaleSince ?? null);
    return minutes !== null
      ? `Nothing received for ${minutes} min`
      : 'Nothing received';
  }

  if (p.trackingStaleReason === 'no_gps') {
    return `Heartbeat ${relTime(p.lastActiveAt)} · last position ${relTime(p.lastUpdatedAt)}`;
  }

  if (p.currentStatus === 'offline') {
    return `Went offline ${relTime(p.lastActiveAt)}`;
  }

  const accuracy = p.accuracy != null ? ` · accuracy ${Math.round(p.accuracy)} m` : '';
  return `${relTime(p.lastUpdatedAt)}${accuracy}`;
}

/**
 * Map types that must stay free of any Leaflet import.
 *
 * Leaflet touches `window` when it is evaluated, so any module that imports it
 * can only be loaded in the browser. The components that draw a map are React
 * Server Components' clients — they ARE server-rendered for the first paint —
 * so they describe what they want to draw with the plain types below and let
 * the browser-only map module turn those descriptions into Leaflet icons.
 */

export type MarkerVisual =
  /** A solid dot with a white ring — a partner or a location node. */
  | { kind: 'dot'; color: string; size?: number }
  /** A soft halo behind the selected marker. */
  | { kind: 'halo'; color: string; size?: number }
  /** A dark pill carrying a name, floating above the marker. */
  | { kind: 'chip'; label: string }
  /** A dark circle carrying the number of partners grouped at this spot. */
  | { kind: 'cluster'; count: number }
  /** The draggable pin used by the address / location pickers. */
  | { kind: 'pin'; color?: string };

export interface OsmMarker {
  id: string;
  lat: number;
  lng: number;
  visual?: MarkerVisual;
  popup?: React.ReactNode;
  draggable?: boolean;
  /** Draw order — a halo belongs under the dot, a chip above it. */
  zIndexOffset?: number;
  /** Open the popup as soon as the marker is on the map. */
  autoOpen?: boolean;
  onClick?: () => void;
  onDragEnd?: (lat: number, lng: number) => void;
}

/**
 * The basemap treatment.
 *
 *   standard — the OpenStreetMap raster tiles as they are.
 *   muted    — desaturated and lightened, so the markers are the only thing
 *              that reads on an operations screen.
 *   dark     — inverted, for a dark operations chrome.
 */
export type MapTone = 'standard' | 'muted' | 'dark';

export interface OsmMapProps {
  /** [latitude, longitude]. */
  center: [number, number];
  zoom?: number;
  /** Height class of the map container — the map fills its parent. */
  className?: string;
  markers?: OsmMarker[];
  /** Fired when the map itself is clicked. */
  onPick?: (lat: number, lng: number) => void;
  /** Fired whenever the zoom level changes (user zoom, buttons, clustering). */
  onZoomChange?: (zoom: number) => void;
  /** Hands the raw Leaflet map to the caller for imperative panning. */
  onReady?: (map: unknown) => void;
  tone?: MapTone;
  scrollWheelZoom?: boolean;
  dragging?: boolean;
  zoomControl?: boolean;
  /** Hides the attribution when the caller renders its own. */
  hideAttribution?: boolean;
}
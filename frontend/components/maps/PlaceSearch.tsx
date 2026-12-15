"use client";

/**
 * Place search — the OpenStreetMap replacement for the Google Places
 * autocomplete.
 *
 * Nominatim asks for at most one request per second, so the lookup is
 * debounced and a request in flight is never duplicated. Photon is used as a
 * fallback provider when Nominatim rate-limits or fails.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, MapPin, Search } from 'lucide-react';
import { searchPlaces, type PlaceSuggestion } from '@/utils/geocode';

interface PlaceSearchProps {
  onSelect: (place: PlaceSuggestion) => void;
  placeholder?: string;
  /** Bias the results around a point (the current map centre). */
  near?: { lat: number; lng: number };
  /** ISO country code the results are restricted to. */
  country?: string;
  /** Classes for the input row; the dropdown is absolutely positioned under it. */
  inputClassName?: string;
  /**
   * Replaces the text field classes outright when a caller needs its own type
   * scale. Tailwind resolves conflicting utilities by stylesheet order, not by
   * the order of the class attribute, so appending would be a coin toss.
   */
  fieldClassName?: string;
  inputStyle?: React.CSSProperties;
  autoFocus?: boolean;
}

const DEBOUNCE_MS = 450;

const DEFAULT_FIELD_CLASS =
  'w-full bg-transparent py-3.5 pl-11 pr-4 text-xs font-bold text-gray-700 outline-none placeholder:font-medium placeholder:text-gray-400';

export default function PlaceSearch({
  onSelect,
  placeholder = 'Search location...',
  near,
  country = 'in',
  inputClassName = '',
  fieldClassName,
  inputStyle,
  autoFocus = false,
}: PlaceSearchProps) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<PlaceSuggestion[]>([]);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const timerRef = useRef<number | null>(null);
  const requestIdRef = useRef(0);

  const runSearch = useCallback(
    async (value: string) => {
      const trimmed = value.trim();
      if (trimmed.length < 3) {
        setResults([]);
        setLoading(false);
        return;
      }

      const requestId = ++requestIdRef.current;
      setLoading(true);
      const places = await searchPlaces(trimmed, { near, country });
      // A slower earlier request must not overwrite a newer one.
      if (requestId !== requestIdRef.current) return;
      setResults(places);
      setActiveIndex(-1);
      setLoading(false);
      setOpen(true);
    },
    [near, country]
  );

  useEffect(() => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      void runSearch(query);
    }, DEBOUNCE_MS);
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, [query, runSearch]);

  // Close the dropdown when the operator clicks away from it.
  useEffect(() => {
    const onPointerDown = (event: MouseEvent) => {
      if (!containerRef.current) return;
      if (!containerRef.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, []);

  const choose = (place: PlaceSuggestion) => {
    setOpen(false);
    setQuery('');
    setResults([]);
    onSelect(place);
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      setOpen(false);
      return;
    }
    if (results.length === 0) return;

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex(index => (index + 1) % results.length);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex(index => (index <= 0 ? results.length - 1 : index - 1));
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      const index = activeIndex >= 0 ? activeIndex : 0;
      const place = results[index];
      if (place) choose(place);
    }
  };

  return (
    <div ref={containerRef} className="relative w-full">
      <div className={`relative flex items-center ${inputClassName}`} style={inputStyle}>
        <Search size={16} className="absolute left-4 z-10 text-gray-400" />
        <input
          type="text"
          value={query}
          autoFocus={autoFocus}
          onChange={event => setQuery(event.target.value)}
          onKeyDown={onKeyDown}
          onFocus={() => results.length > 0 && setOpen(true)}
          placeholder={placeholder}
          aria-label={placeholder}
          className={fieldClassName ?? DEFAULT_FIELD_CLASS}
        />
        {loading && <Loader2 size={16} className="absolute right-4 animate-spin text-gray-400" />}
      </div>

      {open && results.length > 0 && (
        <ul className="absolute left-0 right-0 top-full z-50 mt-1 max-h-64 overflow-y-auto rounded-xl border border-gray-200 bg-white py-1 shadow-lg">
          {results.map((place, index) => (
            <li key={place.id}>
              <button
                type="button"
                onMouseDown={event => event.preventDefault()}
                onClick={() => choose(place)}
                className={`flex w-full items-start gap-2 px-3 py-2 text-left transition-colors ${
                  index === activeIndex ? 'bg-gray-50' : 'hover:bg-gray-50'
                }`}
              >
                <MapPin size={13} className="mt-0.5 shrink-0 text-[#1D2B83]" />
                <span className="min-w-0">
                  <span className="block truncate text-xs font-bold text-gray-700">
                    {place.label.split(',')[0]}
                  </span>
                  <span className="block truncate text-[10px] font-medium text-gray-400">
                    {place.label}
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}

      {open && !loading && query.trim().length >= 3 && results.length === 0 && (
        <div className="absolute left-0 right-0 top-full z-50 mt-1 rounded-xl border border-gray-200 bg-white px-3 py-2 text-[10px] font-bold uppercase tracking-widest text-gray-400 shadow-lg">
          No place found — pick a point on the map instead
        </div>
      )}
    </div>
  );
}
/**
 * Dynamic city configuration for BharatClap.
 *
 * Primary source: GET /api/cities (server-driven from catalog.cities).
 * Fallback: hardcoded seed data (used until first successful fetch).
 *
 * All consumer code should use the exported functions, not the raw array.
 */

import { apiClient } from './api';

export interface ServiceCity {
  id: string;
  code?: string;
  name: string;
  state: string;
  active: boolean;
  status: 'LIVE' | 'COMING_SOON' | 'PAUSED' | 'HIDDEN' | 'active' | 'coming_soon';
  badge?: string;
  isDefault?: boolean;
  aliases?: string[];
}

// ── Hardcoded fallback (kept until first API response) ────────────────────────
const FALLBACK_CITIES: ServiceCity[] = [
  { id: 'bengaluru', name: 'Bengaluru', state: 'Karnataka', active: true, status: 'LIVE', badge: 'Active', isDefault: true },
  { id: 'mumbai', name: 'Mumbai', state: 'Maharashtra', active: false, status: 'COMING_SOON', badge: 'Coming Soon' },
  { id: 'delhi-ncr', name: 'Delhi NCR', state: 'Delhi', active: false, status: 'COMING_SOON', badge: 'Coming Soon' },
  { id: 'hyderabad', name: 'Hyderabad', state: 'Telangana', active: false, status: 'COMING_SOON', badge: 'Coming Soon' },
  { id: 'pune', name: 'Pune', state: 'Maharashtra', active: false, status: 'COMING_SOON', badge: 'Coming Soon' },
  { id: 'chennai', name: 'Chennai', state: 'Tamil Nadu', active: false, status: 'COMING_SOON', badge: 'Coming Soon' },
];

let _cities: ServiceCity[] = FALLBACK_CITIES;
let _fetched = false;

/**
 * Fetch cities from the server. Called once on app init.
 * ponytail: no retry loop — stale fallback is fine for a few minutes.
 */
export async function fetchCities(): Promise<void> {
  if (_fetched) return;
  try {
    const { data } = await apiClient.get('/cities', { silent: true } as any);
    if (Array.isArray(data) && data.length > 0) {
      _cities = data.map((c: any, i: number) => ({
        id: c.id || c.code?.toLowerCase() || `city-${i}`,
        code: c.code,
        name: c.name,
        state: c.state,
        active: c.status === 'LIVE',
        status: c.status,
        badge: c.status === 'LIVE' ? 'Active' : c.status === 'COMING_SOON' ? 'Coming Soon' : c.status,
        isDefault: i === 0 && c.status === 'LIVE',
        aliases: c.aliases || [],
      }));
      _fetched = true;
    }
  } catch {
    // ponytail: swallow — fallback cities are good enough
  }
}

// ── Public API (same signatures as before) ────────────────────────────────────

/** @deprecated Use SERVICE_CITIES only for read access. Prefer getActiveCities(). */
export const SERVICE_CITIES: ServiceCity[] = FALLBACK_CITIES;

export const getActiveCities = (): ServiceCity[] =>
  _cities.filter((c) => c.active || c.status === 'LIVE');

export const getComingSoonCities = (): ServiceCity[] =>
  _cities.filter((c) => !c.active && (c.status === 'COMING_SOON' || c.status === 'coming_soon'));

export const getDefaultCity = (): ServiceCity =>
  _cities.find((c) => c.isDefault) || _cities.find((c) => c.active) || _cities[0];

/**
 * Checks whether a given city name is currently serviceable.
 * Checks name and aliases (case-insensitive).
 */
export const isCityServiceable = (cityName?: string | null): boolean => {
  if (!cityName) return false;
  const normalized = cityName.trim().toLowerCase();

  return getActiveCities().some((city) => {
    const cName = city.name.toLowerCase();
    if (cName === normalized || normalized.includes(cName)) return true;
    // Check aliases
    if (city.aliases?.some((alias) => normalized.includes(alias.toLowerCase()))) return true;
    // Legacy Bengaluru/Bangalore matching
    if (city.id === 'bengaluru' || city.code === 'BLR') {
      return normalized === 'bangalore' || normalized.includes('bangalore');
    }
    return false;
  });
};

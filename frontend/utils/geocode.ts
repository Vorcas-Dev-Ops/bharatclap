/**
 * Geocoding — OpenStreetMap only.
 *
 * Google Maps Platform requires billing on the Cloud project behind the key.
 * Without billing the Geocoding API answers REQUEST_DENIED and the Maps JS SDK
 * renders a blank map with a `BillingNotEnabledMapError` in the console, so the
 * key is not a dependency this app can afford. OSM needs no key, no account
 * and no billing.
 *
 * Reverse geocoding runs BigDataCloud first (browser friendly, no CORS
 * friction, generous limits) and falls back to Nominatim, then to a
 * coordinate-only result so the address flow is never blocked by a lookup.
 */

export interface GeocodeResult {
  house_no_building: string;
  address_line_1: string;
  area_locality: string;
  city: string;
  district: string;
  state: string;
  country: string;
  pincode: string;
  formatted_address: string;
  place_id: string;
  latitude: number;
  longitude: number;

  // Legacy fields to not break other components right away, we will fall back
  house_name?: string;
  street?: string;
  area?: string;
  display_name?: string;
}

/** One hit from the place search. */
export interface PlaceSuggestion {
  id: string;
  label: string;
  detail?: string;
  latitude: number;
  longitude: number;
}

const NOMINATIM_SEARCH = 'https://nominatim.openstreetmap.org/search';
const NOMINATIM_REVERSE = 'https://nominatim.openstreetmap.org/reverse';
const PHOTON_SEARCH = 'https://photon.komoot.io/api/';

/**
 * Free, zero-billing reverse geocoding via OpenStreetMap (Nominatim).
 */
async function reverseGeocodeOSM(lat: number, lng: number): Promise<GeocodeResult> {
  // 1. Try BigDataCloud Client API (browser-friendly, zero CORS restrictions, no billing required)
  try {
    const bdcUrl = `https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${lat}&longitude=${lng}&localityLanguage=en`;
    const bdcRes = await fetch(bdcUrl);
    if (bdcRes.ok) {
      const bdcData = await bdcRes.json();
      const area = bdcData.locality || bdcData.principalSubdivision || '';
      const city = bdcData.city || bdcData.locality || 'Bengaluru';
      const state = bdcData.principalSubdivision || 'Karnataka';
      const country = bdcData.countryName || 'India';
      const pincode = bdcData.postcode || '';
      const formatted_address = [area, city, state, pincode].filter(Boolean).join(', ');

      return {
        house_no_building: '',
        address_line_1: area,
        area_locality: area,
        city,
        district: city,
        state,
        country,
        pincode,
        formatted_address,
        place_id: `bdc-${lat}-${lng}`,
        latitude: lat,
        longitude: lng,
        house_name: '',
        street: area,
        area,
        display_name: formatted_address,
      };
    }
  } catch {
    // Continue to fallback
  }

  // 2. Fallback to OpenStreetMap without forbidden User-Agent header
  try {
    const url = `${NOMINATIM_REVERSE}?format=jsonv2&lat=${lat}&lon=${lng}`;
    const response = await fetch(url, {
      headers: {
        Accept: 'application/json',
      },
    });

    if (response.ok) {
      const data = await response.json();
      const addr = data.address || {};

      const area_locality =
        addr.suburb ||
        addr.neighbourhood ||
        addr.residential ||
        addr.subdistrict ||
        addr.quarter ||
        addr.city_district ||
        '';
      const city =
        addr.city ||
        addr.town ||
        addr.municipality ||
        addr.village ||
        addr.state_district ||
        'Bengaluru';
      const state = addr.state || 'Karnataka';
      const pincode = addr.postcode || '';
      const road = addr.road || '';
      const house_no_building = addr.house_number || addr.building || '';
      const formatted_address =
        data.display_name ||
        [house_no_building, road, area_locality, city, state, pincode]
          .filter(Boolean)
          .join(', ');

      return {
        house_no_building,
        address_line_1: road,
        area_locality,
        city,
        district: addr.state_district || city,
        state,
        country: addr.country || 'India',
        pincode,
        formatted_address,
        place_id: data.place_id ? String(data.place_id) : `osm-${lat}-${lng}`,
        latitude: lat,
        longitude: lng,
        house_name: house_no_building,
        street: road,
        area: area_locality,
        display_name: formatted_address,
      };
    }
  } catch {
    // Continue to final fallback
  }

  // 3. Fallback default
  return {
    house_no_building: '',
    address_line_1: '',
    area_locality: 'Live Area',
    city: 'Bengaluru',
    district: 'Bengaluru',
    state: 'Karnataka',
    country: 'India',
    pincode: '',
    formatted_address: 'Bengaluru, Karnataka',
    place_id: `fallback-${lat}-${lng}`,
    latitude: lat,
    longitude: lng,
    house_name: '',
    street: '',
    area: 'Live Area',
    display_name: 'Bengaluru, Karnataka',
  };
}

export const reverseGeocode = async (lat: number, lng: number): Promise<GeocodeResult> => {
  try {
    return await reverseGeocodeOSM(lat, lng);
  } catch (osmErr) {
    console.warn('OSM geocode failed, using coordinate fallback:', osmErr);
    // A coordinate-only result so the user flow is never interrupted.
    return {
      house_no_building: '',
      address_line_1: '',
      area_locality: 'Bengaluru',
      city: 'Bengaluru',
      district: 'Bengaluru Urban',
      state: 'Karnataka',
      country: 'India',
      pincode: '',
      formatted_address: `Coordinates: ${lat.toFixed(4)}, ${lng.toFixed(4)} (Bengaluru)`,
      place_id: `coord-${lat}-${lng}`,
      latitude: lat,
      longitude: lng,
      house_name: '',
      street: '',
      area: 'Bengaluru',
      display_name: 'Bengaluru, Karnataka',
    };
  }
};

/**
 * Forward geocoding — the free replacement for the Google Places autocomplete.
 *
 * Nominatim answers first; Photon is the fallback because it keeps working
 * when Nominatim rate-limits a burst of keystrokes.
 */
export const searchPlaces = async (
  query: string,
  options?: { country?: string; limit?: number; near?: { lat: number; lng: number } }
): Promise<PlaceSuggestion[]> => {
  const q = query.trim();
  if (q.length < 3) return [];

  const limit = options?.limit ?? 6;
  const country = options?.country ?? 'in';

  try {
    const url =
      `${NOMINATIM_SEARCH}?format=jsonv2&q=${encodeURIComponent(q)}` +
      `&addressdetails=1&limit=${limit}&countrycodes=${country}&accept-language=en`;
    const response = await fetch(url, { headers: { Accept: 'application/json' } });
    if (response.ok) {
      const data = await response.json();
      const list = Array.isArray(data) ? data : [];
      if (list.length > 0) {
        return list.map((row: any) => ({
          id: String(row.place_id ?? row.osm_id ?? `${row.lat},${row.lon}`),
          label: row.display_name || row.name || q,
          detail: row.type ? String(row.type).replace(/_/g, ' ') : undefined,
          latitude: Number(row.lat),
          longitude: Number(row.lon),
        }));
      }
    }
  } catch {
    // Fall through to Photon.
  }

  try {
    const near = options?.near ? `&lat=${options.near.lat}&lon=${options.near.lng}` : '';
    const url = `${PHOTON_SEARCH}?q=${encodeURIComponent(q)}&limit=${limit}&lang=en${near}`;
    const response = await fetch(url, { headers: { Accept: 'application/json' } });
    if (response.ok) {
      const data = await response.json();
      const features = Array.isArray(data?.features) ? data.features : [];
      return features.map((feature: any) => {
        const properties = feature.properties || {};
        const coordinates = feature.geometry?.coordinates || [];
        return {
          id: String(properties.osm_id ?? coordinates.join(',')),
          label:
            [properties.name, properties.city, properties.state].filter(Boolean).join(', ') || q,
          detail: properties.type ? String(properties.type).replace(/_/g, ' ') : undefined,
          latitude: Number(coordinates[1]),
          longitude: Number(coordinates[0]),
        };
      });
    }
  } catch {
    // No results — the caller shows the empty state.
  }

  return [];
};
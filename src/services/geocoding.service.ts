import fetch from 'node-fetch';
import { logger } from '../utils/logger';

/**
 * Google Maps Geocoding — converts addresses to lat/lng and back.
 * The legacy backend allowed an admin-managed API key override (Integration model) on top
 * of the env var; that lookup isn't ported yet (depends on the admin/integrations module),
 * so this only reads GOOGLE_MAPS_API_KEY. Re-add the DB override when that module lands.
 */
const GEOCODE_BASE = 'https://maps.googleapis.com/maps/api/geocode/json';
const PLACES_AUTOCOMPLETE_BASE = 'https://maps.googleapis.com/maps/api/place/autocomplete/json';
const GEOLOCATE_BASE = 'https://www.googleapis.com/geolocation/v1/geolocate';

function getGoogleMapsApiKey(): string | null {
  return process.env.GOOGLE_MAPS_API_KEY?.trim() || null;
}

interface AddressComponent {
  long_name: string;
  types: string[];
}

interface ParsedAddress {
  line1: string;
  line2: string;
  city: string;
  state: string;
  pincode: string;
}

function parseAddressComponents(components: AddressComponent[]): ParsedAddress {
  const streetNumber = components.find((c) => c.types.includes('street_number'))?.long_name || '';
  const route = components.find((c) => c.types.includes('route'))?.long_name || '';
  const sublocality =
    components.find((c) => c.types.some((t) => ['sublocality', 'sublocality_level_1', 'neighborhood'].includes(t)))?.long_name || '';
  const locality = components.find((c) => c.types.includes('locality'))?.long_name || '';
  const admin1 =
    components.find((c) => c.types.some((t) => ['administrative_area_level_1', 'administrative_area_level_2'].includes(t)))?.long_name || '';
  const postalCode = components.find((c) => c.types.includes('postal_code'))?.long_name || '';

  return {
    line1: streetNumber || route ? [streetNumber, route].filter(Boolean).join(' ') : '',
    line2: sublocality,
    city: locality || sublocality || admin1 || '',
    state: admin1 || '',
    pincode: postalCode || '',
  };
}

export interface GeocodeResult {
  latitude: number;
  longitude: number;
  line1: string;
  line2: string;
  city: string;
  state: string;
  pincode: string;
}

export async function geocodeAddress(address: string): Promise<GeocodeResult | null> {
  const trimmed = String(address || '').trim();
  if (!trimmed) return null;

  const key = getGoogleMapsApiKey();
  if (!key) {
    logger.warn('Geocoding: No Google Maps API key configured');
    return null;
  }

  try {
    const url = new URL(GEOCODE_BASE);
    url.searchParams.set('address', trimmed);
    url.searchParams.set('key', key);

    const res = await fetch(url.toString());
    const data = (await res.json()) as { status: string; results?: Array<{ geometry: { location: { lat: number; lng: number } }; address_components?: AddressComponent[]; formatted_address?: string }> };
    if (data.status !== 'OK' || !data.results?.length) return null;

    const result = data.results[0];
    const { lat, lng } = result.geometry.location;
    const parsed = parseAddressComponents(result.address_components || []);

    return {
      latitude: lat,
      longitude: lng,
      line1: parsed.line1 || result.formatted_address || trimmed,
      line2: parsed.line2,
      city: parsed.city,
      state: parsed.state,
      pincode: parsed.pincode,
    };
  } catch (err) {
    logger.error('Geocoding API error', { error: (err as Error).message });
    return null;
  }
}

export interface ReverseGeocodeResult {
  line1: string;
  line2: string;
  city: string;
  state: string;
  pincode: string;
}

export async function reverseGeocode(latitude: number, longitude: number): Promise<ReverseGeocodeResult | null> {
  if (latitude == null || longitude == null || Number.isNaN(Number(latitude)) || Number.isNaN(Number(longitude))) {
    return null;
  }

  const key = getGoogleMapsApiKey();
  if (!key) {
    logger.warn('Reverse geocoding: No Google Maps API key configured');
    return null;
  }

  try {
    const url = new URL(GEOCODE_BASE);
    url.searchParams.set('latlng', `${latitude},${longitude}`);
    url.searchParams.set('key', key);

    const res = await fetch(url.toString());
    const data = (await res.json()) as { status: string; results?: Array<{ address_components?: AddressComponent[]; formatted_address?: string }> };
    if (data.status !== 'OK' || !data.results?.length) return null;

    const result = data.results[0];
    const parsed = parseAddressComponents(result.address_components || []);
    return { line1: parsed.line1 || result.formatted_address || '', line2: parsed.line2, city: parsed.city, state: parsed.state, pincode: parsed.pincode };
  } catch (err) {
    logger.error('Reverse geocoding API error', { error: (err as Error).message });
    return null;
  }
}

export interface AddressSuggestion {
  name: string;
  addr: string;
  latitude?: number;
  longitude?: number;
  placeId?: string;
}

export async function searchAddressSuggestions(query: string, options: { latitude?: number; longitude?: number } = {}): Promise<AddressSuggestion[]> {
  const trimmed = String(query || '').trim();
  if (trimmed.length < 2) return [];

  const key = getGoogleMapsApiKey();
  if (!key) {
    const geo = await geocodeAddress(trimmed);
    if (!geo) return [];
    const name = geo.line2 || geo.city || trimmed.split(',')[0].trim();
    const addr = [geo.line1, geo.line2, geo.city, geo.state, geo.pincode].filter(Boolean).join(', ');
    return [{ name, addr, latitude: geo.latitude, longitude: geo.longitude }];
  }

  try {
    const url = new URL(PLACES_AUTOCOMPLETE_BASE);
    url.searchParams.set('input', trimmed);
    url.searchParams.set('key', key);
    url.searchParams.set('components', 'country:in');
    url.searchParams.set('types', 'geocode|establishment');

    const { latitude, longitude } = options;
    if (latitude != null && longitude != null && !Number.isNaN(Number(latitude)) && !Number.isNaN(Number(longitude))) {
      url.searchParams.set('location', `${latitude},${longitude}`);
      url.searchParams.set('radius', '50000');
    }

    const res = await fetch(url.toString());
    const data = (await res.json()) as {
      status: string;
      predictions?: Array<{ structured_formatting?: { main_text?: string; secondary_text?: string }; description?: string; place_id?: string }>;
    };

    if (data.status !== 'OK' || !Array.isArray(data.predictions)) {
      if (data.status === 'ZERO_RESULTS') return [];
      const geo = await geocodeAddress(trimmed);
      if (!geo) return [];
      const name = geo.line2 || geo.city || trimmed.split(',')[0].trim();
      const addr = [geo.line1, geo.line2, geo.city, geo.state, geo.pincode].filter(Boolean).join(', ');
      return [{ name, addr, latitude: geo.latitude, longitude: geo.longitude }];
    }

    return data.predictions.slice(0, 8).map((p) => ({
      name: p.structured_formatting?.main_text || p.description || trimmed,
      addr: p.structured_formatting?.secondary_text || p.description || '',
      placeId: p.place_id,
    }));
  } catch (err) {
    logger.error('Places autocomplete error', { error: (err as Error).message });
    return [];
  }
}

export async function getApproximateLocation(): Promise<{ latitude: number; longitude: number; accuracy?: number } | null> {
  const key = getGoogleMapsApiKey();
  if (!key) {
    logger.warn('Approximate location: No Google Maps API key configured');
    return null;
  }

  try {
    const res = await fetch(`${GEOLOCATE_BASE}?key=${encodeURIComponent(key)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ considerIp: true }),
    });
    const data = (await res.json()) as { error?: { message?: string }; location?: { lat: number; lng: number }; accuracy?: number };

    if (data.error) {
      logger.warn('Approximate location API error', { error: data.error.message || data.error });
      return null;
    }

    const lat = data.location?.lat;
    const lng = data.location?.lng;
    if (lat == null || lng == null || Number.isNaN(Number(lat)) || Number.isNaN(Number(lng))) return null;

    return { latitude: Number(lat), longitude: Number(lng), accuracy: data.accuracy != null ? Number(data.accuracy) : undefined };
  } catch (err) {
    logger.error('Approximate location error', { error: (err as Error).message });
    return null;
  }
}

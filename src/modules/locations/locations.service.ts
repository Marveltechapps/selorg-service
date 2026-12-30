import { Integration } from '../admin/integration.model';
import {
  lookupPlaceDetails,
  lookupPlaceSuggestions,
  parseGoogleAddressComponents,
  reverseGeocode as reverseGeocodeCore,
  toLine1,
  type AddressComponent,
} from '../../services/geocoding.service';

const GEOLOCATE_BASE = 'https://www.googleapis.com/geolocation/v1/geolocate';

async function getGoogleMapsApiKey(): Promise<string | null> {
  try {
    const integ = await Integration.findOne({ service: 'google_maps', isActive: true }).lean();
    const key = (integ as { apiKey?: string } | null)?.apiKey?.trim() || process.env.GOOGLE_MAPS_API_KEY?.trim();
    return key || null;
  } catch {
    return process.env.GOOGLE_MAPS_API_KEY?.trim() || null;
  }
}

export interface AddressSuggestion {
  placeId: string;
  description: string;
  mainText: string;
  secondaryText: string;
}

export async function searchAddressSuggestions(
  q: string,
  opts: { latitude?: number; longitude?: number } = {},
): Promise<AddressSuggestion[]> {
  const predictions = await lookupPlaceSuggestions(q, { ...opts, types: 'geocode' });
  if (!predictions) return [];
  return predictions.map((prediction) => ({
    placeId: prediction.placeId,
    description: prediction.description,
    mainText: prediction.mainText || prediction.description,
    secondaryText: prediction.secondaryText,
  }));
}

export async function getApproximateLocation(): Promise<{
  latitude: number;
  longitude: number;
  accuracy: number;
} | null> {
  const key = await getGoogleMapsApiKey();
  if (!key) return null;

  const url = `${GEOLOCATE_BASE}?key=${key}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ considerIp: true }),
  });

  const data = (await res.json()) as {
    location?: { lat: number; lng: number };
    accuracy?: number;
  };
  if (!data?.location) return null;

  return {
    latitude: data.location.lat,
    longitude: data.location.lng,
    accuracy: data.accuracy || 0,
  };
}

export interface ReverseLocationResult {
  latitude: number;
  longitude: number;
  formattedAddress: string;
  line1: string;
  line2: string;
  city: string;
  state: string;
  pincode: string;
}

/** Reverse-geocode real GPS coordinates via Google Geocoding (server key). */
export async function reverseGeocodeLocation(
  latitude: number,
  longitude: number,
): Promise<ReverseLocationResult | null> {
  if (
    latitude == null ||
    longitude == null ||
    Number.isNaN(Number(latitude)) ||
    Number.isNaN(Number(longitude))
  ) {
    return null;
  }

  const geo = await reverseGeocodeCore(Number(latitude), Number(longitude));
  if (!geo) return null;

  // Google's formatted_address from result[0] is often street-thin.
  // Prefer the enriched label produced by multi-result merge.
  const formattedAddress =
    geo.formattedAddress ||
    [geo.line1, geo.line2, geo.city, geo.state, geo.pincode].filter(Boolean).join(', ');

  return {
    latitude: Number(latitude),
    longitude: Number(longitude),
    formattedAddress,
    line1: geo.line1 || '',
    line2: geo.line2 || '',
    city: geo.city || '',
    state: geo.state || '',
    pincode: geo.pincode || '',
  };
}

function fromPlaceAddressComponents(
  components: AddressComponent[],
  formatted: string,
  lat: number,
  lng: number,
): ReverseLocationResult {
  const parsed = parseGoogleAddressComponents(components, formatted);
  return {
    latitude: lat,
    longitude: lng,
    formattedAddress: formatted,
    line1: toLine1(parsed, formatted),
    line2: parsed.line2,
    city: parsed.city,
    state: parsed.state,
    pincode: parsed.pincode,
  };
}

/** Resolve a Places autocomplete `placeId` to coordinates + address parts. */
export async function getPlaceDetails(placeId: string): Promise<ReverseLocationResult | null> {
  const id = String(placeId || '').trim();
  if (!id) return null;

  const details = await lookupPlaceDetails(id);
  if (!details) return null;

  const lat = details.latitude;
  const lng = details.longitude;
  const formatted = details.formattedAddress;
  const components = details.components;

  // Prefer structured Places components first (same parser as reverse geocode).
  if (components.length > 0) {
    const fromComponents = fromPlaceAddressComponents(components, formatted, lat, lng);
    if (fromComponents.city || fromComponents.line2 || fromComponents.pincode || fromComponents.line1) {
      return fromComponents;
    }
  }

  const reversed = await reverseGeocodeLocation(lat, lng);
  if (reversed) return reversed;

  return {
    latitude: lat,
    longitude: lng,
    formattedAddress: formatted,
    line1: formatted.split(',')[0]?.trim() || '',
    line2: '',
    city: '',
    state: '',
    pincode: '',
  };
}

export interface PincodePlace {
  city: string;
  state: string;
  area: string;
}

function cleanPinLocality(name: string, city: string): string {
  const trimmed = name.replace(/\s*\([^)]*\)\s*$/, '').trim();
  if (!trimmed) return '';
  if (city && trimmed.toLowerCase() === city.toLowerCase()) return '';
  return trimmed;
}

/** India Post PIN payload → city/state. Returns null when the PIN is unknown. */
export function parseIndiaPostPincode(payload: unknown): PincodePlace | null {
  const rows = Array.isArray(payload) ? payload : [];
  const first = rows[0] as { Status?: string; PostOffice?: Array<Record<string, unknown>> | null } | undefined;
  const offices = first?.Status === 'Success' && Array.isArray(first.PostOffice) ? first.PostOffice : [];
  const office = offices.find((row) => row.DeliveryStatus === 'Delivery') || offices[0];
  if (!office) return null;
  const city = String(office.District || office.Division || '').trim();
  const state = String(office.State || '').trim();
  if (!city && !state) return null;
  return { city, state, area: cleanPinLocality(String(office.Name || ''), city) };
}

/** Server-side PIN lookup so the browser never calls the public postal API. */
export async function lookupIndianPincode(pin: string): Promise<PincodePlace | null> {
  if (!/^\d{6}$/.test(pin)) return null;
  try {
    const res = await fetch(`https://api.postalpincode.in/pincode/${pin}`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    return parseIndiaPostPincode(await res.json());
  } catch {
    return null;
  }
}

import { Integration } from '../admin/integration.model';

const PLACES_AUTOCOMPLETE_BASE = 'https://maps.googleapis.com/maps/api/place/autocomplete/json';
const GEOLOCATE_BASE = 'https://www.googleapis.com/geolocation/v1/geolocate';

async function getGoogleMapsApiKey(): Promise<string | null> {
  try {
    const integ = await Integration.findOne({ service: 'google_maps', isActive: true }).lean();
    const key = (integ as any)?.apiKey?.trim() || process.env.GOOGLE_MAPS_API_KEY?.trim();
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
  const key = await getGoogleMapsApiKey();
  if (!key) return [];

  const url = new URL(PLACES_AUTOCOMPLETE_BASE);
  url.searchParams.set('input', q);
  url.searchParams.set('key', key);
  url.searchParams.set('types', 'geocode');
  url.searchParams.set('components', 'country:in');
  if (opts.latitude != null && opts.longitude != null) {
    url.searchParams.set('location', `${opts.latitude},${opts.longitude}`);
    url.searchParams.set('radius', '50000');
  }

  const res = await fetch(url.toString());
  const data: any = await res.json();

  if (data.status !== 'OK' && data.status !== 'ZERO_RESULTS') return [];

  return (data.predictions || []).map((p: any) => ({
    placeId: p.place_id,
    description: p.description,
    mainText: p.structured_formatting?.main_text || p.description,
    secondaryText: p.structured_formatting?.secondary_text || '',
  }));
}

export async function getApproximateLocation(): Promise<{ latitude: number; longitude: number; accuracy: number } | null> {
  const key = await getGoogleMapsApiKey();
  if (!key) return null;

  const url = `${GEOLOCATE_BASE}?key=${key}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ considerIp: true }),
  });

  const data: any = await res.json();
  if (!data?.location) return null;

  return {
    latitude: data.location.lat,
    longitude: data.location.lng,
    accuracy: data.accuracy || 0,
  };
}

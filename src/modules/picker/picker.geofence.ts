import { PickerWorkLocation } from './picker.models';
import { pickerConfig } from './picker.config';
import { haversineKm, hasCoords } from './picker.format';
import { resolveWarehouseKey } from './picker.hub';
import { AppError } from '../../utils/AppError';

/**
 * Dark-store proximity rules shared by shift readiness (what the app shows) and
 * Start My Shift (what the server enforces), so the two can never disagree.
 * Coordinates and radius come from the hub's `PickerWorkLocation` record.
 */

export type GeofenceStatus = 'inside' | 'outside' | 'poor_accuracy' | 'no_location' | 'hub_unconfigured';

export interface HubGeofence {
  warehouseKey: string;
  name: string;
  latitude: number | null;
  longitude: number | null;
  radiusM: number;
}

export interface GeofenceResult {
  status: GeofenceStatus;
  hub: string | null;
  distanceM: number | null;
  radiusM: number;
  accuracyM: number | null;
  maxAccuracyM: number;
  message: string | null;
}

export interface DeviceFix {
  latitude: number;
  longitude: number;
}

export async function loadHubGeofence(rawKey?: string | null): Promise<HubGeofence | null> {
  if (!rawKey) return null;
  const key = (await resolveWarehouseKey(rawKey, { fallbackToDefault: false })) || rawKey;
  const hub = (await PickerWorkLocation.findOne({ warehouseKey: key })
    .select('warehouseKey name coordinates geofenceRadius')
    .lean()) as { warehouseKey: string; name?: string; coordinates?: { latitude?: number; longitude?: number }; geofenceRadius?: number } | null;
  if (!hub) return null;
  const lat = hub.coordinates?.latitude;
  const lng = hub.coordinates?.longitude;
  const valid = hasCoords(lat, lng);
  return {
    warehouseKey: hub.warehouseKey,
    name: hub.name || 'your dark store',
    latitude: valid ? Number(lat) : null,
    longitude: valid ? Number(lng) : null,
    radiusM: hub.geofenceRadius && hub.geofenceRadius > 0 ? hub.geofenceRadius : pickerConfig.geofenceMeters,
  };
}

export function formatApproxDistance(metres: number): string {
  if (metres < 1000) return `${Math.max(10, Math.round(metres / 10) * 10)} m`;
  return `${(metres / 1000).toFixed(1)} km`;
}

/**
 * An accurate fix is judged on distance alone. A poor fix still counts when its
 * whole uncertainty circle lies inside (or outside) the geofence; otherwise the
 * picker is asked to wait for a better fix rather than being told "off site".
 */
export function evaluateGeofence(
  hub: HubGeofence | null,
  fix?: DeviceFix | null,
  accuracyM?: number | null,
  maxAccuracyM: number = pickerConfig.maxGpsAccuracyMeters,
): GeofenceResult {
  const accuracy = typeof accuracyM === 'number' && Number.isFinite(accuracyM) && accuracyM >= 0 ? Math.round(accuracyM) : null;
  const base = {
    hub: hub?.name ?? null,
    distanceM: null as number | null,
    radiusM: hub?.radiusM ?? pickerConfig.geofenceMeters,
    accuracyM: accuracy,
    maxAccuracyM,
  };

  if (!hub || hub.latitude == null || hub.longitude == null) {
    return {
      ...base,
      status: 'hub_unconfigured',
      message: `${hub?.name || 'Your dark store'} location is not configured. Please contact your store manager.`,
    };
  }
  if (!fix || !hasCoords(fix.latitude, fix.longitude)) {
    return { ...base, status: 'no_location', message: 'Turn on Location/GPS to start your shift.' };
  }

  const distanceM = Math.round(haversineKm(fix.latitude, fix.longitude, hub.latitude, hub.longitude) * 1000);
  const outside = {
    ...base,
    distanceM,
    status: 'outside' as const,
    message: `You are approximately ${formatApproxDistance(distanceM)} from ${hub.name}. Move closer to start your shift.`,
  };
  const inside = { ...base, distanceM, status: 'inside' as const, message: null };

  if (accuracy != null && accuracy > maxAccuracyM) {
    if (distanceM + accuracy <= hub.radiusM) return inside;
    if (distanceM - accuracy > hub.radiusM) return outside;
    return {
      ...base,
      distanceM,
      status: 'poor_accuracy',
      message: 'GPS accuracy is too low. Please wait a few seconds and try again.',
    };
  }
  return distanceM <= hub.radiusM ? inside : outside;
}

export function assertInsideGeofence(result: GeofenceResult): void {
  const details = {
    geofenceStatus: result.status,
    distanceM: result.distanceM,
    allowedRadiusMetres: result.radiusM,
    accuracyM: result.accuracyM,
    maxAccuracyM: result.maxAccuracyM,
    ...(result.distanceM != null ? { distanceKm: Math.round(result.distanceM / 100) / 10 } : {}),
  };
  switch (result.status) {
    case 'inside':
      return;
    case 'outside':
      throw new AppError(result.message!, 403, 'OUTSIDE_GEOFENCE', details);
    case 'poor_accuracy':
      throw new AppError(result.message!, 422, 'GPS_ACCURACY_LOW', details);
    case 'no_location':
      throw new AppError(result.message!, 400, 'LOCATION_REQUIRED', details);
    case 'hub_unconfigured':
      throw new AppError(result.message!, 409, 'HUB_LOCATION_MISSING', details);
  }
}

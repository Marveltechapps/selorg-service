import { hasCoords, haversineKm } from './picker.format';

export type ShiftLocationStatus = 'inside' | 'outside' | 'poor_accuracy' | 'no_location' | 'hub_unconfigured';

export interface ShiftLocationAssessment {
  locationStatus: ShiftLocationStatus;
  onSite: boolean;
  distanceM: number | null;
  /** User-facing sentence when this reading cannot start a shift. */
  blocker: string | null;
}

function finite(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

/**
 * Decide whether a device fix is good enough to start a shift.
 * A reading wider than the fence cannot prove the picker is outside, so that
 * is "poor accuracy" rather than a distance error. A hub with no pin does not
 * block the start; the attendance row is flagged for review.
 */
export function assessClockLocation(input: {
  latitude?: unknown;
  longitude?: unknown;
  accuracyM?: unknown;
  hubLatitude?: unknown;
  hubLongitude?: unknown;
  hubName?: string | null;
  geofenceM: number;
}): ShiftLocationAssessment {
  const lat = finite(input.latitude);
  const lng = finite(input.longitude);
  if (!hasCoords(lat, lng)) {
    return {
      locationStatus: 'no_location',
      onSite: false,
      distanceM: null,
      blocker: 'Turn on Location/GPS to start your shift.',
    };
  }

  const hubLat = finite(input.hubLatitude);
  const hubLng = finite(input.hubLongitude);
  const fence = input.geofenceM > 0 ? input.geofenceM : 150;
  if (!hasCoords(hubLat, hubLng)) {
    return {
      locationStatus: 'hub_unconfigured',
      onSite: false,
      distanceM: null,
      blocker: null,
    };
  }

  const accuracy = finite(input.accuracyM);
  if (accuracy != null && accuracy > fence) {
    return {
      locationStatus: 'poor_accuracy',
      onSite: false,
      distanceM: null,
      blocker: 'GPS accuracy is too low. Please wait a few seconds and try again.',
    };
  }

  const distanceM = Math.round(haversineKm(lat as number, lng as number, hubLat as number, hubLng as number) * 1000);
  if (distanceM > fence) {
    const name = input.hubName || 'your hub';
    const blocker = distanceM >= 100_000
      ? `You are ${(distanceM / 1000).toFixed(1)} km from ${name}. Your GPS is not at this dark store.`
      : `You are ${distanceM} m from ${name}. Move within ${fence} m.`;
    return {
      locationStatus: 'outside',
      onSite: false,
      distanceM,
      blocker,
    };
  }

  return { locationStatus: 'inside', onSite: true, distanceM, blocker: null };
}

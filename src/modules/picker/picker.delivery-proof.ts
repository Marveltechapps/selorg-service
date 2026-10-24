import { haversineKm, hasCoords } from './picker.format';

/** A rider must be this close to the drop pin to arrive or complete. */
export const DROP_RADIUS_METERS = 200;

export interface DropProximityProblem {
  status: number;
  code: string;
  message: string;
}

/**
 * Proof of presence at the drop. Returns a problem when the fix is missing,
 * the drop has no pin, or the rider is farther than {@link DROP_RADIUS_METERS}.
 */
export function dropProximityProblem(
  rider: { latitude?: number; longitude?: number } | null | undefined,
  drop: { latitude?: number | null; longitude?: number | null } | null | undefined,
): DropProximityProblem | null {
  if (!rider || !hasCoords(rider.latitude, rider.longitude)) {
    return {
      status: 400,
      code: 'LOCATION_REQUIRED',
      message: 'Share your location to complete this delivery.',
    };
  }
  if (!drop || !hasCoords(drop.latitude, drop.longitude)) {
    return {
      status: 409,
      code: 'DROP_LOCATION_UNKNOWN',
      message: 'This drop has no map pin, so it cannot be confirmed from here.',
    };
  }
  const meters = haversineKm(
    rider.latitude as number,
    rider.longitude as number,
    Number(drop.latitude),
    Number(drop.longitude),
  ) * 1000;
  if (meters > DROP_RADIUS_METERS) {
    return {
      status: 409,
      code: 'TOO_FAR_FROM_DROP',
      message: 'You are too far from the drop to mark this delivered.',
    };
  }
  return null;
}

/**
 * Untagged orders belong to the default hub only. A tagged order belongs to
 * that hub alone, so a rider at another hub cannot claim it.
 */
export function riderMayTakeHub(
  riderHub: string,
  offerHubKey: string | null | undefined,
  defaultHub: string,
): boolean {
  const rider = String(riderHub || '').trim() || defaultHub;
  const offer = String(offerHubKey || '').trim();
  if (!offer) return rider === defaultHub;
  return offer === rider;
}

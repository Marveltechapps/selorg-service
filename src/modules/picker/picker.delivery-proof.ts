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
 * A missing pin or a fix beyond 200 m does not trap the rider. The delivery is
 * saved for a supervisor to review. A missing GPS fix is still refused.
 */
export function pendingReviewForDrop(problem: DropProximityProblem | null): { pendingReview: boolean; reason: string } {
  if (problem?.code === 'DROP_LOCATION_UNKNOWN' || problem?.code === 'TOO_FAR_FROM_DROP') {
    return { pendingReview: true, reason: problem.message };
  }
  return { pendingReview: false, reason: '' };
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

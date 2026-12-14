import { PickerWorkLocation } from './picker.models';
import { logger } from '../../utils/logger';

/**
 * The rider and picker apps read hubs from PickerWorkLocation (home card,
 * clock-in geofence, pickup pin, profile). The admin dashboard edits the
 * DarkStore collection. This copies one dark store into PickerWorkLocation so
 * a dashboard edit (name, address, map pin, active flag) reaches the apps
 * immediately, instead of waiting for someone to open the hub list.
 */
export type DarkStoreLike = {
  _id: unknown;
  name?: string;
  isActive?: boolean;
  location?: { coordinates?: number[] } | null;
  address?: { line1?: string; city?: string; state?: string } | null;
};

export function workLocationUpdate(store: DarkStoreLike): Record<string, unknown> {
  const [lng, lat] = store.location?.coordinates ?? [];
  const addr = store.address;
  const update: Record<string, unknown> = {
    name: store.name,
    address: addr ? [addr.line1, addr.city, addr.state].filter(Boolean).join(', ') : null,
    type: 'darkstore',
    isActive: store.isActive !== false,
  };
  if (Number.isFinite(lat) && Number.isFinite(lng)) {
    update.coordinates = { latitude: lat, longitude: lng };
    update.geo = { type: 'Point', coordinates: [lng, lat] };
  }
  return update;
}

export async function syncDarkStoreWorkLocation(
  store: DarkStoreLike,
  opts: { notify?: boolean } = {},
): Promise<void> {
  const key = String(store._id);
  const update = workLocationUpdate(store);
  await PickerWorkLocation.updateOne({ warehouseKey: key }, { $set: update }, { upsert: true });
  if (opts.notify) notifyHubUpdated(key, update);
}

/** A deleted dark store must stop being offered and stop matching clock-ins. */
export async function deactivateDarkStoreWorkLocation(storeId: unknown): Promise<void> {
  const key = String(storeId);
  await PickerWorkLocation.updateOne({ warehouseKey: key }, { $set: { isActive: false } });
  notifyHubUpdated(key, { isActive: false });
}

/** Tells riders connected to this hub's room to re-read their hub. */
function notifyHubUpdated(hubKey: string, update: Record<string, unknown>): void {
  void import('../../services/realtime.service')
    .then(({ emitToHubRiders }) => {
      emitToHubRiders(hubKey, 'hub:updated', {
        hubId: hubKey,
        name: update.name ?? null,
        address: update.address ?? null,
        coordinates: update.coordinates ?? null,
        isActive: update.isActive ?? null,
      });
    })
    .catch((err) => {
      logger.warn('[hub] hub:updated emit failed', { hubKey, error: (err as Error).message });
    });
}

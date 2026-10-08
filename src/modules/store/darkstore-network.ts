import { Types } from 'mongoose';
import { AppError } from '../../utils/AppError';
import { DarkStore } from './dark-store.model';
import { ContainerStall } from '../stall-managers/stall.model';
import { StallArea, StallEmployee, nextCode } from '../stall-network/stall-network.models';

/** One main dark store every 5 km, covering that radius. */
export const DARKSTORE_SPACING_KM = 5;
/** Container stores planned under each main dark store. */
export const STALLS_PER_DARKSTORE = 9;

export interface StorePoint {
  id: string;
  code: string;
  name: string;
  lat: number;
  lng: number;
}

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function readStorePoint(location: unknown): { lat: number; lng: number } | null {
  const coordinates = (location as { coordinates?: unknown } | null)?.coordinates;
  if (!Array.isArray(coordinates) || coordinates.length < 2) return null;
  const lng = Number(coordinates[0]);
  const lat = Number(coordinates[1]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return { lat, lng };
}

export function assertStorePoint(lat: number, lng: number): void {
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180 || (lat === 0 && lng === 0)) {
    throw AppError.badRequest('Enter a real latitude and longitude for the dark store.');
  }
}

/**
 * Nearest active dark store whose 5 km radius covers the customer.
 * Overlapping circles go to the closer store.
 */
export function coveringDarkStore<T extends StorePoint & { serviceRadius?: number }>(
  lat: number,
  lng: number,
  stores: T[],
): { store: T; distanceKm: number } | null {
  let best: { store: T; distanceKm: number } | null = null;
  for (const store of stores) {
    if (!Number.isFinite(store.lat) || !Number.isFinite(store.lng)) continue;
    const configured = store.serviceRadius && store.serviceRadius > 0 ? store.serviceRadius : DARKSTORE_SPACING_KM;
    const radius = Math.min(configured, DARKSTORE_SPACING_KM);
    const distanceKm = haversineKm(lat, lng, store.lat, store.lng);
    if (distanceKm <= radius && (!best || distanceKm < best.distanceKm)) best = { store, distanceKm };
  }
  return best;
}

export interface ServingDarkStore {
  id: Types.ObjectId;
  code: string;
  name: string;
  distanceKm: number;
  serviceRadius: number;
  avgPickPackTime: number;
  operatingHours: { open: string; close: string };
  areaId: string | null;
  areaCode: string | null;
  areaName: string | null;
}

/** The dark store (and its stall area) that fulfils a customer at this pin. */
export async function matchServingDarkStore(latitude: number, longitude: number): Promise<ServingDarkStore | null> {
  const lat = Number(latitude);
  const lng = Number(longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  const rows = await DarkStore.find({ isActive: true })
    .select('name code location serviceRadius avgPickPackTime operatingHours')
    .lean();
  const points = rows.map((row) => {
    const point = readStorePoint(row.location);
    return {
      id: String(row._id),
      code: row.code,
      name: row.name,
      lat: point?.lat ?? Number.NaN,
      lng: point?.lng ?? Number.NaN,
      serviceRadius: row.serviceRadius,
    };
  });
  const hit = coveringDarkStore(lat, lng, points);
  if (!hit) return null;
  const row = rows.find((item) => String(item._id) === hit.store.id);
  if (!row) return null;
  const area = await StallArea.findOne({ darkStoreId: row._id }).select('code name').lean();
  return {
    id: row._id as Types.ObjectId,
    code: row.code,
    name: row.name,
    distanceKm: Math.round(hit.distanceKm * 10) / 10,
    serviceRadius: DARKSTORE_SPACING_KM,
    avgPickPackTime: row.avgPickPackTime,
    operatingHours: row.operatingHours,
    areaId: area ? String(area._id) : null,
    areaCode: area?.code ?? null,
    areaName: area?.name ?? null,
  };
}

/** Closest other dark store, or null when the list is empty. */
export function nearestDarkStore(
  lat: number,
  lng: number,
  stores: StorePoint[],
  excludeId?: string,
): { store: StorePoint; distanceKm: number } | null {
  let best: { store: StorePoint; distanceKm: number } | null = null;
  for (const store of stores) {
    if (excludeId && store.id === excludeId) continue;
    if (!Number.isFinite(store.lat) || !Number.isFinite(store.lng)) continue;
    const distanceKm = haversineKm(lat, lng, store.lat, store.lng);
    if (!best || distanceKm < best.distanceKm) best = { store, distanceKm };
  }
  return best;
}

export function spacingConflictMessage(code: string, name: string, distanceKm: number): string {
  const km = (Math.round(distanceKm * 100) / 100).toFixed(2);
  return `${code} (${name}) is ${km} km away. Dark stores must be at least ${DARKSTORE_SPACING_KM} km apart. Each one is the main store for ${STALLS_PER_DARKSTORE} container stores.`;
}

export async function assertDarkStoreSpacing(lat: number, lng: number, excludeId?: string): Promise<void> {
  assertStorePoint(lat, lng);
  const rows = await DarkStore.find(excludeId ? { _id: { $ne: excludeId } } : {})
    .select('name code location')
    .lean();
  const points: StorePoint[] = rows.map((row) => {
    const point = readStorePoint(row.location);
    return {
      id: String(row._id),
      code: row.code,
      name: row.name,
      lat: point?.lat ?? Number.NaN,
      lng: point?.lng ?? Number.NaN,
    };
  });
  const nearest = nearestDarkStore(lat, lng, points, excludeId);
  if (nearest && nearest.distanceKm < DARKSTORE_SPACING_KM) {
    throw AppError.conflict(
      spacingConflictMessage(nearest.store.code, nearest.store.name, nearest.distanceKm),
      'DARKSTORE_TOO_CLOSE',
    );
  }
}

function escapeName(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Open a stall area for a new main dark store: 9 container stores, none built yet. */
export async function provisionStallArea(store: {
  _id: Types.ObjectId;
  name: string;
  code: string;
  address?: { city?: string };
}) {
  const existing = await StallArea.findOne({ darkStoreId: store._id });
  if (existing) return existing;
  let name = store.name.trim().slice(0, 60);
  const clash = await StallArea.findOne({ name: new RegExp(`^${escapeName(name)}$`, 'i') }).select('_id').lean();
  if (clash) name = `${name.slice(0, Math.max(0, 54 - store.code.length))} · ${store.code}`;
  return StallArea.create({
    code: await nextCode('area'),
    name,
    darkStoreId: store._id,
    darkStoreCode: store.code,
    darkStoreName: store.name,
    city: store.address?.city ?? '',
    targetStalls: STALLS_PER_DARKSTORE,
    notes: `Main dark store every ${DARKSTORE_SPACING_KM} km, with ${STALLS_PER_DARKSTORE} container stores.`,
  });
}

export async function syncStallAreaStore(store: {
  _id: Types.ObjectId;
  name: string;
  code: string;
  address?: { city?: string };
}) {
  await StallArea.updateOne(
    { darkStoreId: store._id },
    { $set: { darkStoreCode: store.code, darkStoreName: store.name, city: store.address?.city ?? '' } },
  );
}

/** Refuse to delete a dark store that still has container stores or stall staff. */
export async function assertDarkStoreDeletable(storeId: Types.ObjectId, name: string): Promise<void> {
  const area = await StallArea.findOne({ darkStoreId: storeId }).select('_id code').lean();
  const [stalls, staff] = await Promise.all([
    ContainerStall.countDocuments({ darkStoreId: storeId }),
    area ? StallEmployee.countDocuments({ areaId: area._id, status: { $ne: 'exited' } }) : Promise.resolve(0),
  ]);
  if (stalls || staff) {
    throw AppError.conflict(
      `${name} still has ${stalls} container store${stalls === 1 ? '' : 's'} and ${staff} stall employee${staff === 1 ? '' : 's'}. Clear them before deleting the dark store.`,
      'DARKSTORE_IN_USE',
    );
  }
  if (area) await StallArea.deleteOne({ _id: area._id });
}

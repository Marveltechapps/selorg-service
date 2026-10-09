import mongoose from 'mongoose';
import { Vehicle } from '../rider/rider.models';
import { PickerUser } from '../picker/picker.models';
import { PickerBulkBatch, type IPickerBulkBatch } from '../picker/picker.rider.models';
import { getRiderPosition } from '../../services/realtime.service';
import { PLANNING_STATUSES, RUN_STATUSES, type StoreScope } from './ops.shared';

const LIVE_STATUSES = [...PLANNING_STATUSES, 'ready', ...RUN_STATUSES];
const FRESH_MS = 15 * 60_000;

interface Gps {
  latitude?: number;
  longitude?: number;
  timestamp?: Date;
}

interface OperatorPin {
  _id: mongoose.Types.ObjectId;
  name?: string;
  isOnline?: boolean;
  onBreak?: boolean;
  gpsLocation?: Gps;
  activeBatchId?: string | null;
}

function ago(ts: number | Date | null | undefined): string {
  if (!ts) return '—';
  const ms = Date.now() - new Date(ts).getTime();
  if (!Number.isFinite(ms) || ms < 45_000) return 'just now';
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} d ago`;
}

function place(lat?: number | null, lng?: number | null, fallback?: string | null): string {
  if (lat != null && lng != null && Number.isFinite(lat) && Number.isFinite(lng)) {
    return `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
  }
  return fallback?.trim() || '—';
}

function nextStop(batch: IPickerBulkBatch | undefined, storeName: string) {
  if (!batch) return '—';
  const pending = [...(batch.stops ?? [])].filter((s) => s.status === 'pending').sort((a, b) => a.seq - b.seq);
  if (pending[0]) return pending[0].customerName || pending[0].address || pending[0].orderNumber || 'Next stop';
  if (RUN_STATUSES.includes(batch.status)) return storeName ? `Return to ${storeName}` : 'Returning';
  return '—';
}

function remaining(batch: IPickerBulkBatch | undefined): number | null {
  if (!batch) return null;
  return (batch.stops ?? []).filter((s) => s.status === 'pending').length;
}

export async function listTracking(scope: StoreScope) {
  const vehicleFilter: Record<string, unknown> = { mode: 'bulk', status: { $ne: 'retired' } };
  if (scope !== null) vehicleFilter.homeStoreId = { $in: scope };
  const batchFilter: Record<string, unknown> = { source: 'admin', status: { $in: LIVE_STATUSES } };
  if (scope !== null) batchFilter.storeId = { $in: scope };

  const [vehicles, batches] = await Promise.all([
    Vehicle.find(vehicleFilter).select('vehicleId type status homeStoreId homeStoreCode homeStoreName assignedRiderId assignedRiderName location').limit(200).lean(),
    PickerBulkBatch.find(batchFilter).sort({ assignedAt: -1 }).limit(200),
  ]);

  const riderIds = [
    ...new Set(
      [
        ...vehicles.map((v) => v.assignedRiderId),
        ...batches.map((b) => String(b.pickerId)),
      ].filter((id): id is string => Boolean(id && mongoose.isValidObjectId(id))),
    ),
  ];
  const operators = riderIds.length
    ? ((await PickerUser.find({ _id: { $in: riderIds } })
        .select('name isOnline onBreak gpsLocation activeBatchId')
        .lean()) as unknown as OperatorPin[])
    : [];
  const pins = await Promise.all(operators.map(async (op) => ({ id: String(op._id), live: await getRiderPosition(String(op._id)) })));
  const liveById = new Map(pins.map((p) => [p.id, p.live]));
  const opById = new Map(operators.map((op) => [String(op._id), op]));

  const batchByReg = new Map<string, IPickerBulkBatch>();
  const batchByPicker = new Map<string, IPickerBulkBatch>();
  for (const batch of batches) {
    if (batch.vehicleRegistrationNumber && !batchByReg.has(batch.vehicleRegistrationNumber)) batchByReg.set(batch.vehicleRegistrationNumber, batch);
    const pickerId = String(batch.pickerId);
    if (!batchByPicker.has(pickerId)) batchByPicker.set(pickerId, batch);
  }

  const seen = new Set<string>();
  const rows: Array<{
    id: string;
    vehicle: string;
    vehicleType: string;
    driver: string;
    location: string;
    latitude: number | null;
    longitude: number | null;
    nextStop: string;
    lastPing: string;
    fresh: boolean;
    ordersLeft: number | null;
    batchId: string | null;
    status: { key: string; label: string; tone: 'blue' | 'amber' | 'grey' | 'green' };
    store: string;
  }> = [];

  const push = (input: {
    registration: string;
    vehicleType: string;
    vehicleStatus: string;
    store: string;
    riderId: string;
    riderName: string;
    parkedAt: string;
    batch?: IPickerBulkBatch;
  }) => {
    if (seen.has(input.registration)) return;
    seen.add(input.registration);
    const op = input.riderId ? opById.get(input.riderId) : undefined;
    const redis = input.riderId ? liveById.get(input.riderId) : null;
    const gps = op?.gpsLocation;
    const lat = redis?.lat ?? gps?.latitude ?? null;
    const lng = redis?.lng ?? gps?.longitude ?? null;
    const pingAt = redis?.ts ?? (gps?.timestamp ? new Date(gps.timestamp).getTime() : null);
    const fresh = pingAt != null && Date.now() - pingAt <= FRESH_MS;
    const batch = input.batch;
    let status: { key: string; label: string; tone: 'blue' | 'amber' | 'grey' | 'green' };
    if (input.vehicleStatus === 'maintenance') status = { key: 'service', label: 'In service', tone: 'amber' };
    else if (batch && RUN_STATUSES.includes(batch.status)) status = { key: 'on_route', label: 'On route', tone: 'blue' };
    else if (batch && (batch.status === 'loading' || batch.status === 'ready')) status = { key: 'loading', label: 'Loading', tone: 'amber' };
    else if (batch && batch.status === 'assigned') status = { key: 'loading', label: 'Assigned', tone: 'amber' };
    else if (op?.onBreak) status = { key: 'stopped', label: 'On break', tone: 'grey' };
    else status = { key: 'parked', label: fresh && op?.isOnline ? 'Idle' : 'Parked', tone: 'grey' };

    const left = remaining(batch);
    rows.push({
      id: input.registration,
      vehicle: input.registration,
      vehicleType: input.vehicleType,
      driver: op?.name || input.riderName || '—',
      location: place(lat, lng, input.parkedAt),
      latitude: lat,
      longitude: lng,
      nextStop: nextStop(batch, input.store),
      lastPing: ago(pingAt),
      fresh,
      ordersLeft: left,
      batchId: batch?.batchId ?? null,
      status,
      store: input.store || '—',
    });
  };

  for (const vehicle of vehicles) {
    const riderId = vehicle.assignedRiderId && mongoose.isValidObjectId(vehicle.assignedRiderId) ? vehicle.assignedRiderId : '';
    const batch = batchByReg.get(vehicle.vehicleId) || (riderId ? batchByPicker.get(riderId) : undefined);
    push({
      registration: vehicle.vehicleId,
      vehicleType: vehicle.type,
      vehicleStatus: vehicle.status,
      store: vehicle.homeStoreCode || vehicle.homeStoreName || '',
      riderId: batch ? String(batch.pickerId) : riderId,
      riderName: vehicle.assignedRiderName || '',
      parkedAt: vehicle.location || vehicle.homeStoreName || '',
      batch,
    });
  }

  for (const batch of batches) {
    const registration = batch.vehicleRegistrationNumber || batch.batchId;
    push({
      registration,
      vehicleType: batch.vehicleType,
      vehicleStatus: 'active',
      store: batch.storeCode || batch.storeName || '',
      riderId: String(batch.pickerId),
      riderName: batch.operatorName || '',
      parkedAt: batch.storeName || '',
      batch,
    });
  }

  const onRoute = rows.filter((r) => r.status.key === 'on_route').length;
  const loading = rows.filter((r) => r.status.key === 'loading').length;
  const inService = rows.filter((r) => r.status.key === 'service').length;
  const parked = rows.filter((r) => r.status.key === 'parked' || r.status.key === 'stopped').length;
  const live = rows.filter((r) => r.fresh || r.status.key === 'on_route' || r.status.key === 'loading').length;
  const deliveriesRemaining = rows.reduce((sum, r) => sum + (r.ordersLeft ?? 0), 0);

  return {
    asOf: new Date().toISOString(),
    kpis: { vehicles: rows.length, live, onRoute, loading, parked, inService, deliveriesRemaining },
    rows,
  };
}

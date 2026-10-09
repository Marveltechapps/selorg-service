import mongoose from 'mongoose';
import { DarkStore } from '../store/dark-store.model';
import type { IOrder } from '../orders/order.model';
import { recordAuditLog } from '../../services/audit.service';
import { AppError } from '../../utils/AppError';
import { assertScope, inScope, type Actor, type StoreScope } from './fleet.service';

export { assertScope, inScope, type Actor, type StoreScope };

/** B2B bulk orders (created from the Bulk Orders page). Rider-app cluster batches reuse `deliveryType: 'bulk'` for customer orders. */
export const B2B_FILTER = { deliveryType: 'bulk', orderNumber: { $regex: /^BLK-\d+$/ } };
export const CLOSED_ORDER = ['cancelled', 'delivered'];
/** Last B2B stage at which an order can still join a batch (6 = rider assigned). */
export const LAST_BATCHABLE_STAGE = 6;
/** Packed orders (stage 4+) can be loaded. */
export const LOADABLE_STAGE = 4;
export const UNITS_PER_BAG = 10;
export const PLANNING_STATUSES = ['assigned', 'loading'];
export const RUN_STATUSES = ['dispatched', 'in_transit'];
/** Open customer orders that can still be put on a delivery batch. */
export const BATCHABLE_STATUSES = ['pending', 'confirmed', 'getting-packed'];

export const STAGE_LABELS = ['Order Created', 'Payment Confirmed', 'Processing', 'Picking', 'Packed', 'Ready for Delivery', 'Rider Assigned', 'Out for Delivery', 'Delivered'];

export const BATCH_STATUS_VIEW: Record<string, { label: string; tone: string }> = {
  assigned: { label: 'Planned', tone: 'grey' },
  loading: { label: 'Loading', tone: 'amber' },
  ready: { label: 'Loaded', tone: 'blue' },
  dispatched: { label: 'Dispatched', tone: 'blue' },
  in_transit: { label: 'In transit', tone: 'blue' },
  completed: { label: 'Completed', tone: 'green' },
  cancelled: { label: 'Cancelled', tone: 'grey' },
};

export const stageOf = (o: Pick<IOrder, 'adminFulfillment'>) => o.adminFulfillment?.stage ?? 0;
export const unitsOf = (o: Pick<IOrder, 'items'>) => (o.items ?? []).reduce((s, i) => s + (Number(i.quantity) || 0), 0);
export const bagsFor = (units: number) => Math.max(1, Math.ceil(units / UNITS_PER_BAG));
export const clientOf = (o: Pick<IOrder, 'adminFulfillment' | 'customerName'>) => o.adminFulfillment?.displayName || o.customerName || 'Client';
export const notOnBatch = { $or: [{ bulkBatchId: null }, { bulkBatchId: { $exists: false } }, { bulkBatchId: '' }] };

export function todayStartIst(): Date {
  const ymd = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
  return new Date(`${ymd}T00:00:00+05:30`);
}

export const istDay = (d: Date | string | null | undefined) =>
  d ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(d)) : null;

export const istTime = (d: Date | string | null | undefined) =>
  d ? new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(d)) : null;

export const escapeRx = (s: string) => new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');

/** Scope candidates (ids and codes) narrowed to dark-store ObjectIds, for `storeId` fields. */
export function storeObjectIds(scope: StoreScope): mongoose.Types.ObjectId[] | null {
  if (scope === null) return null;
  return scope.filter((v) => mongoose.isValidObjectId(v)).map((v) => new mongoose.Types.ObjectId(v));
}

export async function resolveDarkStore(id: string, scope: StoreScope) {
  const store = mongoose.isValidObjectId(id) ? await DarkStore.findById(id).select('name code isActive location').lean() : null;
  if (!store || !store.isActive) throw AppError.badRequest('Choose an active dark store', [{ field: 'storeId', message: 'Inactive or unknown store' }]);
  assertScope(scope, String(store._id), store.code);
  const coords = (store as { location?: { coordinates?: number[] } }).location?.coordinates;
  return {
    id: String(store._id),
    code: store.code,
    name: store.name,
    latitude: coords && coords.length === 2 ? coords[1] : undefined,
    longitude: coords && coords.length === 2 ? coords[0] : undefined,
  };
}

export async function audit(
  module: string,
  actor: Actor,
  action: string,
  entityType: string,
  entityId: string,
  details: Record<string, unknown>,
  severity: 'info' | 'warning' = 'info',
) {
  await recordAuditLog({ module, action, entityType, entityId, severity, details: { by: actor.name, ...details }, userId: actor.userId, ipAddress: actor.ip, userAgent: actor.userAgent });
}

/** Next `PREFIX-n` above the highest existing number (and `floor`). */
export async function nextSequence(model: mongoose.Model<any>, field: string, prefix: string, floor: number): Promise<string> {
  const rows = await model.aggregate<{ n: number }>([
    { $match: { [field]: { $regex: `^${prefix}-\\d+$` } } },
    { $project: { n: { $toInt: { $arrayElemAt: [{ $split: [`$${field}`, '-'] }, 1] } } } },
    { $group: { _id: null, n: { $max: '$n' } } },
  ]);
  return `${prefix}-${Math.max(floor, rows[0]?.n ?? 0) + 1}`;
}

export const isDuplicateKey = (err: unknown) => (err as { code?: number }).code === 11000;

export function assertFresh(updatedAt: Date | string | undefined, expected: string, what: string) {
  if (!updatedAt || new Date(updatedAt).toISOString() !== new Date(expected).toISOString()) {
    throw AppError.conflict(`This ${what} was changed by someone else. Reload and try again.`, 'STALE_RECORD');
  }
}

export function diff(before: Record<string, unknown>, after: Record<string, unknown>) {
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  for (const [k, to] of Object.entries(after)) {
    if (to === undefined) continue;
    if (JSON.stringify(before[k] ?? null) !== JSON.stringify(to ?? null)) changes[k] = { from: before[k] ?? null, to };
  }
  return changes;
}

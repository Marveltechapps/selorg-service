import mongoose from 'mongoose';
import type { z } from 'zod';
import { PickerUser } from '../picker/picker.models';
import { PickerBulkBatch } from '../picker/picker.rider.models';
import { Vehicle } from '../rider/rider.models';
import { claimPublicId } from '../../utils/publicUserId';
import { AppError } from '../../utils/AppError';
import { todayIst } from './bulk-delivery.validation';
import { assertFresh, assertScope, audit, escapeRx, isDuplicateKey, resolveDarkStore, storeObjectIds, type Actor, type StoreScope } from './ops.shared';
import type { CreateOperatorInput, UpdateOperatorInput, operatorQuerySchema } from './ops.validation';

const LICENCE_WARN_DAYS = 30;
const VEHICLE_CLASS_LABEL: Record<string, string> = { auto: 'Auto', ev_auto: 'E-Auto', van: 'Van' };

interface OperatorDoc {
  _id: mongoose.Types.ObjectId;
  uniqueId?: string;
  name?: string;
  phone: string;
  status: string;
  vehicleType?: string;
  storeId?: mongoose.Types.ObjectId | null;
  currentLocationId?: string;
  activeBatchId?: string | null;
  activeOrderId?: string | null;
  drivingLicence?: { number?: string; validTill?: Date };
  shiftWindow?: { start?: string; end?: string };
  updatedAt: Date;
}

const ymd = (d?: Date | null) => (d ? new Date(d).toISOString().slice(0, 10) : null);
const dateOf = (s: string) => new Date(`${s}T00:00:00.000Z`);
const addDays = (s: string, n: number) => new Date(Date.parse(`${s}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

function licenceHealth(validTill?: Date) {
  const till = ymd(validTill);
  const today = todayIst();
  if (!till) return { status: 'missing' as const, label: 'No licence on file' };
  if (till < today) return { status: 'expired' as const, label: `Expired ${till}` };
  if (till <= addDays(today, LICENCE_WARN_DAYS)) return { status: 'due' as const, label: `Renew by ${till}` };
  return { status: 'valid' as const, label: `Valid till ${till}` };
}

function toOperatorRow(op: OperatorDoc, stores: Map<string, { code: string; name: string }>, vehicles: Map<string, { id: string; registration: string }>) {
  const store = op.storeId ? stores.get(String(op.storeId)) : undefined;
  const licence = licenceHealth(op.drivingLicence?.validTill);
  const availability =
    op.status !== 'ACTIVE' ? 'Inactive' : op.activeBatchId ? `On ${op.activeBatchId}` : licence.status === 'expired' || licence.status === 'missing' ? 'Blocked — licence' : 'Available';
  return {
    id: String(op._id),
    code: op.uniqueId ?? '',
    name: op.name ?? '',
    phone: op.phone,
    status: op.status,
    availability,
    store: op.storeId ? { id: String(op.storeId), code: store?.code ?? op.currentLocationId ?? '', name: store?.name ?? '' } : null,
    vehicleType: op.vehicleType ?? '',
    vehicleTypeLabel: VEHICLE_CLASS_LABEL[op.vehicleType ?? ''] ?? op.vehicleType ?? '',
    licence: { number: op.drivingLicence?.number ?? '', validTill: ymd(op.drivingLicence?.validTill), ...licence },
    shift: { start: op.shiftWindow?.start ?? '', end: op.shiftWindow?.end ?? '' },
    activeBatchId: op.activeBatchId || null,
    defaultVehicle: vehicles.get(String(op._id)) ?? null,
    updatedAt: new Date(op.updatedAt).toISOString(),
  };
}

async function decorate(ops: OperatorDoc[]) {
  const storeIds = [...new Set(ops.map((o) => (o.storeId ? String(o.storeId) : '')).filter(Boolean))];
  const { DarkStore } = await import('../store/dark-store.model');
  const [stores, vehicles] = await Promise.all([
    DarkStore.find({ _id: { $in: storeIds } }).select('code name').lean(),
    Vehicle.find({ assignedRiderId: { $in: ops.map((o) => String(o._id)) }, status: { $ne: 'retired' } }).select('vehicleId assignedRiderId').lean(),
  ]);
  return {
    stores: new Map(stores.map((s) => [String(s._id), { code: s.code, name: s.name }])),
    vehicles: new Map((vehicles as Array<{ _id: unknown; vehicleId: string; assignedRiderId: string }>).map((v) => [v.assignedRiderId, { id: String(v._id), registration: v.vehicleId }])),
  };
}

const BULK_OPERATOR = { workforceRole: 'rider', deliveryMode: 'bulk' };

export async function listOperators(query: z.infer<typeof operatorQuerySchema>, scope: StoreScope) {
  const ids = storeObjectIds(scope);
  const base: Record<string, unknown> = { ...BULK_OPERATOR, ...(ids ? { storeId: { $in: ids } } : {}) };
  if (query.storeId) {
    if (!mongoose.isValidObjectId(query.storeId)) throw AppError.badRequest('Unknown store');
    assertScope(scope, query.storeId);
    base.storeId = new mongoose.Types.ObjectId(query.storeId);
  }
  const today = dateOf(todayIst());
  const warnBy = dateOf(addDays(todayIst(), LICENCE_WARN_DAYS));
  const free = { $or: [{ activeBatchId: null }, { activeBatchId: '' }, { activeBatchId: { $exists: false } }] };
  const tabs: Record<string, Record<string, unknown>> = {
    all: { status: 'ACTIVE' },
    on_batch: { status: 'ACTIVE', activeBatchId: { $nin: [null, ''] } },
    available: { status: 'ACTIVE', 'drivingLicence.validTill': { $gte: today }, ...free },
    licence_due: { status: 'ACTIVE', $or: [{ 'drivingLicence.validTill': { $lte: warnBy } }, { 'drivingLicence.validTill': null }] },
    inactive: { status: { $ne: 'ACTIVE' } },
  };
  const filter: Record<string, unknown> = { ...base, ...tabs[query.tab] };
  if (query.q) {
    const rx = escapeRx(query.q);
    filter.$and = [{ $or: [{ name: rx }, { phone: rx }, { uniqueId: rx }, { 'drivingLicence.number': rx }] }];
  }
  const [docs, total, active, onBatch, available, licenceDue] = await Promise.all([
    PickerUser.find(filter).sort({ name: 1 }).skip((query.page - 1) * query.limit).limit(query.limit).lean(),
    PickerUser.countDocuments(filter),
    PickerUser.countDocuments({ ...base, ...tabs.all }),
    PickerUser.countDocuments({ ...base, ...tabs.on_batch }),
    PickerUser.countDocuments({ ...base, ...tabs.available }),
    PickerUser.countDocuments({ ...base, ...tabs.licence_due }),
  ]);
  const ops = docs as unknown as OperatorDoc[];
  const { stores, vehicles } = await decorate(ops);
  return {
    rows: ops.map((o) => toOperatorRow(o, stores, vehicles)),
    total,
    page: query.page,
    limit: query.limit,
    kpis: { active, onBatch, available, licenceDue },
  };
}

async function rowFor(id: unknown) {
  const op = (await PickerUser.findById(id).lean()) as unknown as OperatorDoc;
  const { stores, vehicles } = await decorate([op]);
  return toOperatorRow(op, stores, vehicles);
}

async function checkDefaultVehicle(vehicleId: string, storeId: string, operatorId?: string) {
  const v = (await Vehicle.findById(vehicleId).lean()) as {
    _id: mongoose.Types.ObjectId; vehicleId: string; status: string; mode?: string; homeStoreId?: string; assignedRiderId?: string | null; assignedRiderName?: string | null;
  } | null;
  if (!v) throw AppError.badRequest('Vehicle not found', [{ field: 'vehicleId', message: 'Unknown vehicle' }]);
  if (v.status === 'retired') throw AppError.conflict(`${v.vehicleId} is retired`, 'VEHICLE_UNAVAILABLE');
  if (v.mode !== 'bulk') throw AppError.conflict(`${v.vehicleId} is a single-order vehicle`, 'VEHICLE_NOT_BULK');
  if (v.homeStoreId !== storeId) throw AppError.conflict(`${v.vehicleId} belongs to another dark store`, 'VEHICLE_STORE_MISMATCH');
  if (v.assignedRiderId && v.assignedRiderId !== operatorId) {
    throw AppError.conflict(`${v.vehicleId} is already assigned to ${v.assignedRiderName || 'another operator'}`, 'VEHICLE_ASSIGNED');
  }
  return v;
}

async function claimVehicle(vehicleId: string, operatorId: string, name: string) {
  const res = await Vehicle.updateOne(
    { _id: vehicleId, $or: [{ assignedRiderId: null }, { assignedRiderId: '' }, { assignedRiderId: { $exists: false } }, { assignedRiderId: operatorId }] },
    { $set: { assignedRiderId: operatorId, assignedRiderName: name } },
  );
  if (res.matchedCount !== 1) throw AppError.conflict('That vehicle was just assigned to someone else', 'VEHICLE_ASSIGNED');
}

export async function createOperator(input: CreateOperatorInput, scope: StoreScope, actor: Actor) {
  const store = await resolveDarkStore(input.storeId, scope);
  if (await PickerUser.exists({ phone: input.phone })) {
    throw AppError.conflict('An account already uses this mobile number', 'PHONE_EXISTS');
  }
  if (await PickerUser.exists({ ...BULK_OPERATOR, 'drivingLicence.number': input.licenceNumber })) {
    throw AppError.conflict('Another operator already uses this licence number', 'LICENCE_EXISTS');
  }
  const vehicle = input.vehicleId ? await checkDefaultVehicle(input.vehicleId, store.id) : null;

  let created: { _id: mongoose.Types.ObjectId };
  try {
    created = await PickerUser.create({
      phone: input.phone,
      name: input.name,
      status: 'ACTIVE',
      approvedAt: new Date(),
      workforceRole: 'rider',
      deliveryMode: 'bulk',
      vehicleType: input.vehicleType,
      vehicleRegistrationNumber: vehicle?.vehicleId,
      locationType: 'darkstore',
      storeId: new mongoose.Types.ObjectId(store.id),
      currentLocationId: store.code,
      drivingLicence: { number: input.licenceNumber, validTill: dateOf(input.licenceValidTill) },
      shiftWindow: { start: input.shiftStart, end: input.shiftEnd },
    });
  } catch (err) {
    if (isDuplicateKey(err)) throw AppError.conflict('An account already uses this mobile number', 'PHONE_EXISTS');
    throw err;
  }
  const id = String(created._id);
  try {
    await claimPublicId(PickerUser, created._id, 'RDR');
    if (vehicle) await claimVehicle(String(vehicle._id), id, input.name);
  } catch (err) {
    await PickerUser.deleteOne({ _id: created._id });
    throw err;
  }
  const row = await rowFor(created._id);
  await audit('bd-ops', actor, 'bulk_operator_create', 'PickerUser', id, {
    code: row.code,
    name: input.name,
    store: store.code,
    vehicleType: input.vehicleType,
    licenceValidTill: input.licenceValidTill,
    shift: `${input.shiftStart}-${input.shiftEnd}`,
    defaultVehicle: vehicle?.vehicleId ?? null,
  });
  return row;
}

export async function updateOperator(id: string, input: UpdateOperatorInput, scope: StoreScope, actor: Actor) {
  const op = (await PickerUser.findOne({ _id: id, ...BULK_OPERATOR }).lean()) as unknown as OperatorDoc | null;
  if (!op) throw AppError.notFound('Operator', id);
  assertScope(scope, op.storeId ? String(op.storeId) : null, op.currentLocationId);
  assertFresh(op.updatedAt, input.updatedAt, 'operator');
  const current = await rowFor(op._id);

  const before = {
    name: current.name,
    storeId: current.store?.id ?? '',
    vehicleType: current.vehicleType,
    licenceNumber: current.licence.number,
    licenceValidTill: current.licence.validTill ?? '',
    shiftStart: current.shift.start,
    shiftEnd: current.shift.end,
    vehicleId: current.defaultVehicle?.id ?? '',
  };
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  for (const key of Object.keys(before) as Array<keyof typeof before>) {
    const to = input[key];
    if (to !== undefined && to !== before[key]) changes[key] = { from: before[key] || null, to: to || null };
  }
  if (!Object.keys(changes).length) throw new AppError('No changes to save', 400, 'NO_CHANGES');

  const shiftStart = input.shiftStart ?? before.shiftStart;
  const shiftEnd = input.shiftEnd ?? before.shiftEnd;
  if (shiftStart && shiftStart === shiftEnd) throw AppError.badRequest('Shift must have a duration', [{ field: 'shiftEnd', message: 'Same as start' }]);
  if ((changes.storeId || changes.vehicleId) && op.activeBatchId) {
    throw AppError.conflict(`${current.name} is on ${op.activeBatchId}; change store or vehicle after the run`, 'OPERATOR_ON_BATCH');
  }
  if (changes.licenceNumber && (await PickerUser.exists({ ...BULK_OPERATOR, _id: { $ne: op._id }, 'drivingLicence.number': input.licenceNumber }))) {
    throw AppError.conflict('Another operator already uses this licence number', 'LICENCE_EXISTS');
  }

  const store = changes.storeId ? await resolveDarkStore(input.storeId!, scope) : null;
  const storeId = store?.id ?? before.storeId;
  // Moving store drops a default vehicle that stays behind, unless a new one is chosen.
  const nextVehicleId = input.vehicleId !== undefined ? input.vehicleId : store && before.vehicleId ? '' : before.vehicleId;
  const vehicleChanged = nextVehicleId !== before.vehicleId;
  if (vehicleChanged && !changes.vehicleId) changes.vehicleId = { from: before.vehicleId || null, to: null };
  const vehicle = vehicleChanged && nextVehicleId ? await checkDefaultVehicle(nextVehicleId, storeId, id) : null;
  const name = input.name ?? before.name;

  const $set: Record<string, unknown> = {};
  if (changes.name) $set.name = input.name;
  if (store) Object.assign($set, { storeId: new mongoose.Types.ObjectId(store.id), currentLocationId: store.code });
  if (changes.vehicleType) $set.vehicleType = input.vehicleType;
  if (changes.licenceNumber) $set['drivingLicence.number'] = input.licenceNumber;
  if (changes.licenceValidTill) $set['drivingLicence.validTill'] = dateOf(input.licenceValidTill!);
  if (changes.shiftStart) $set['shiftWindow.start'] = input.shiftStart;
  if (changes.shiftEnd) $set['shiftWindow.end'] = input.shiftEnd;
  if (vehicleChanged) $set.vehicleRegistrationNumber = vehicle?.vehicleId ?? null;

  if (vehicle) await claimVehicle(String(vehicle._id), id, name);
  const saved = await PickerUser.findOneAndUpdate({ _id: op._id, updatedAt: op.updatedAt }, { $set }, { new: true });
  if (!saved) {
    if (vehicle) await Vehicle.updateOne({ _id: vehicle._id, assignedRiderId: id }, { $set: { assignedRiderId: null, assignedRiderName: null } });
    throw AppError.conflict('This operator was changed by someone else. Reload and try again.', 'STALE_RECORD');
  }
  if (vehicleChanged && before.vehicleId) {
    await Vehicle.updateOne({ _id: before.vehicleId, assignedRiderId: id }, { $set: { assignedRiderId: null, assignedRiderName: null } });
  }
  if (changes.name) await Vehicle.updateMany({ assignedRiderId: id }, { $set: { assignedRiderName: name } });

  const row = await rowFor(op._id);
  if (changes.storeId) changes.storeId = { from: current.store?.code ?? null, to: row.store?.code ?? null };
  if (changes.vehicleId) changes.vehicleId = { from: current.defaultVehicle?.registration ?? null, to: row.defaultVehicle?.registration ?? null };
  await audit('bd-ops', actor, 'bulk_operator_update', 'PickerUser', id, { code: row.code, changes });
  return row;
}

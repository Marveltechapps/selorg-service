import mongoose from 'mongoose';
import { Vehicle } from '../rider/rider.models';
import { DarkStore } from '../store/dark-store.model';
import { PickerBulkBatch } from '../picker/picker.rider.models';
import { recordAuditLog } from '../../services/audit.service';
import { AppError } from '../../utils/AppError';
import {
  BULK_VEHICLE_TYPES,
  vehicleIssues,
  todayIst,
  type CreateVehicleInput,
  type RetireVehicleInput,
  type UpdateVehicleInput,
  type VehicleListQuery,
  type VehicleType,
} from './bulk-delivery.validation';

export interface Actor {
  userId?: string;
  name: string;
  ip?: string;
  userAgent?: string;
}

/** Location ids/codes the caller may touch; `null` = all stores. */
export type StoreScope = string[] | null;

export const ACTIVE_BATCH_STATUSES = ['assigned', 'loading', 'ready', 'dispatched', 'in_transit'];
const DOC_WARN_DAYS = 30;
const SERVICE_INTERVAL_DAYS = 90;
const DAY_MS = 86_400_000;

const STATUS_VIEW: Record<string, { label: string; tone: string }> = {
  active: { label: 'Available', tone: 'green' },
  maintenance: { label: 'In service', tone: 'amber' },
  inactive: { label: 'Inactive', tone: 'grey' },
  retired: { label: 'Retired', tone: 'red' },
};

interface VehicleDoc {
  _id: mongoose.Types.ObjectId;
  id: string;
  vehicleId: string;
  type: VehicleType;
  fuelType: string;
  status: string;
  mode?: 'bulk' | 'single';
  homeStoreId?: string | null;
  homeStoreCode?: string | null;
  homeStoreName?: string | null;
  capacityBags?: number | null;
  capacityKg?: number | null;
  assignedRiderId?: string | null;
  assignedRiderName?: string | null;
  documents?: { rcValidTill?: Date | null; insuranceValidTill?: Date | null; pucValidTill?: Date | null };
  currentOdometerKm?: number;
  nextServiceDueDate?: Date;
  notes?: string | null;
  retiredAt?: Date | null;
  retiredReason?: string | null;
  updatedAt: Date;
}

const ymd = (d?: Date | null) => (d ? new Date(d).toISOString().slice(0, 10) : null);
const dateOf = (s?: string) => (s ? new Date(`${s}T00:00:00.000Z`) : undefined);
const modeFor = (type: string): 'bulk' | 'single' => (BULK_VEHICLE_TYPES.has(type) ? 'bulk' : 'single');

function docHealth(v: VehicleDoc) {
  const today = todayIst();
  const warnBy = new Date(Date.parse(`${today}T00:00:00Z`) + DOC_WARN_DAYS * DAY_MS).toISOString().slice(0, 10);
  const dates = [ymd(v.documents?.rcValidTill), ymd(v.documents?.insuranceValidTill), ymd(v.documents?.pucValidTill)].filter(Boolean) as string[];
  return { expired: dates.some((d) => d < today), expiringSoon: dates.some((d) => d >= today && d <= warnBy) };
}

export function inScope(scope: StoreScope, ...values: unknown[]): boolean {
  if (scope === null) return true;
  const set = new Set(scope.map((s) => s.toLowerCase()));
  return values.some((v) => v != null && set.has(String(v).toLowerCase()));
}

export function assertScope(scope: StoreScope, ...values: unknown[]) {
  if (!inScope(scope, ...values)) throw AppError.forbidden('You do not have access to this location.', 'SCOPE_VIOLATION');
}

async function audit(actor: Actor, action: string, entityId: string, details: Record<string, unknown>, severity: 'info' | 'warning' = 'info') {
  await recordAuditLog({
    module: 'vehicles',
    action,
    entityType: 'Vehicle',
    entityId,
    severity,
    details,
    userId: actor.userId,
    ipAddress: actor.ip,
    userAgent: actor.userAgent,
  });
}

export function toVehicleRow(v: VehicleDoc, extra: { tripsToday?: number; activeBatch?: string | null } = {}) {
  const status = STATUS_VIEW[v.status] ?? { label: v.status, tone: 'grey' };
  return {
    id: String(v._id),
    code: v.id,
    registration: v.vehicleId,
    type: v.type,
    fuelType: v.fuelType,
    mode: v.mode ?? modeFor(v.type),
    homeStore: v.homeStoreId ? { id: v.homeStoreId, code: v.homeStoreCode ?? '', name: v.homeStoreName ?? '' } : null,
    capacityBags: v.capacityBags ?? null,
    capacityKg: v.capacityKg ?? null,
    operator: v.assignedRiderId ? { id: v.assignedRiderId, name: v.assignedRiderName ?? '' } : null,
    status: { key: v.status, ...status },
    documents: {
      rcValidTill: ymd(v.documents?.rcValidTill),
      insuranceValidTill: ymd(v.documents?.insuranceValidTill),
      pucValidTill: ymd(v.documents?.pucValidTill),
      ...docHealth(v),
    },
    odometerKm: v.currentOdometerKm ?? 0,
    nextServiceDue: ymd(v.nextServiceDueDate),
    notes: v.notes ?? '',
    retiredAt: v.retiredAt ?? null,
    retiredReason: v.retiredReason ?? null,
    tripsToday: extra.tripsToday ?? 0,
    activeBatch: extra.activeBatch ?? null,
    updatedAt: new Date(v.updatedAt).toISOString(),
  };
}

function scopeFilter(scope: StoreScope): Record<string, unknown> {
  return scope === null ? {} : { homeStoreId: { $in: scope } };
}

export async function activeBatchByRegistration(regs: string[]): Promise<Map<string, string>> {
  if (!regs.length) return new Map();
  const rows = await PickerBulkBatch.find({ vehicleRegistrationNumber: { $in: regs }, status: { $in: ACTIVE_BATCH_STATUSES } })
    .select('batchId vehicleRegistrationNumber')
    .lean() as Array<{ batchId: string; vehicleRegistrationNumber?: string }>;
  return new Map(rows.map((r) => [String(r.vehicleRegistrationNumber), r.batchId]));
}

async function tripsTodayByRegistration(regs: string[]): Promise<Map<string, number>> {
  if (!regs.length) return new Map();
  const start = new Date(Date.parse(`${todayIst()}T00:00:00+05:30`));
  const rows = await PickerBulkBatch.aggregate<{ _id: string; n: number }>([
    { $match: { vehicleRegistrationNumber: { $in: regs }, assignedAt: { $gte: start }, status: { $ne: 'cancelled' } } },
    { $group: { _id: '$vehicleRegistrationNumber', n: { $sum: 1 } } },
  ]);
  return new Map(rows.map((r) => [r._id, r.n]));
}

export async function listVehicles(query: VehicleListQuery, scope: StoreScope) {
  const base: Record<string, unknown> = { ...scopeFilter(scope) };
  if (query.storeId) base.homeStoreId = scope === null || inScope(scope, query.storeId) ? query.storeId : '__none__';

  const today = new Date(Date.parse(`${todayIst()}T00:00:00Z`));
  const warnBy = new Date(today.getTime() + DOC_WARN_DAYS * DAY_MS);
  const docsDue = {
    $or: [
      { 'documents.rcValidTill': { $lte: warnBy } },
      { 'documents.insuranceValidTill': { $lte: warnBy } },
      { 'documents.pucValidTill': { $lte: warnBy } },
    ],
  };
  const notRetired = { status: { $ne: 'retired' } };
  const tabFilter: Record<string, Record<string, unknown>> = {
    all: notRetired,
    bulk: { ...notRetired, mode: 'bulk' },
    single: { ...notRetired, mode: { $ne: 'bulk' } },
    service: { status: 'maintenance' },
    documents: { ...notRetired, ...docsDue },
    retired: { status: 'retired' },
  };

  const filter: Record<string, unknown> = { ...base, ...tabFilter[query.tab] };
  if (query.q) {
    const rx = new RegExp(query.q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$and = [{ $or: [{ vehicleId: rx }, { id: rx }, { assignedRiderName: rx }, { homeStoreName: rx }] }];
  }

  const [docs, total, kAll, kBulk, kService, kDocs, kRetired] = await Promise.all([
    Vehicle.find(filter).sort({ status: 1, vehicleId: 1 }).skip((query.page - 1) * query.limit).limit(query.limit).lean() as Promise<VehicleDoc[]>,
    Vehicle.countDocuments(filter),
    Vehicle.countDocuments({ ...base, ...notRetired }),
    Vehicle.countDocuments({ ...base, ...tabFilter.bulk }),
    Vehicle.countDocuments({ ...base, ...tabFilter.service }),
    Vehicle.countDocuments({ ...base, ...tabFilter.documents }),
    Vehicle.countDocuments({ ...base, ...tabFilter.retired }),
  ]);
  const regs = docs.map((d) => d.vehicleId);
  const [active, trips] = await Promise.all([activeBatchByRegistration(regs), tripsTodayByRegistration(regs)]);
  return {
    rows: docs.map((d) => toVehicleRow(d, { tripsToday: trips.get(d.vehicleId) ?? 0, activeBatch: active.get(d.vehicleId) ?? null })),
    total,
    page: query.page,
    limit: query.limit,
    kpis: { vehicles: kAll, bulk: kBulk, single: kAll - kBulk, inService: kService, documentsDue: kDocs, retired: kRetired },
  };
}

export async function storeOptions(scope: StoreScope) {
  const stores = await DarkStore.find({ isActive: true }).sort({ code: 1 }).select('name code').lean();
  return stores
    .filter((s) => inScope(scope, String(s._id), s.code))
    .map((s) => ({ id: String(s._id), code: s.code, name: s.name }));
}

async function resolveStore(id: string, scope: StoreScope) {
  const store = await DarkStore.findById(id).select('name code isActive').lean();
  if (!store || !store.isActive) throw AppError.badRequest('Choose an active dark store');
  assertScope(scope, String(store._id), store.code);
  return { homeStoreId: String(store._id), homeStoreCode: store.code, homeStoreName: store.name };
}

async function assertRegistrationFree(reg: string, exceptId?: mongoose.Types.ObjectId) {
  const taken = await Vehicle.exists({ vehicleId: reg, ...(exceptId ? { _id: { $ne: exceptId } } : {}) });
  if (taken) throw AppError.conflict(`${reg} is already in the fleet`, 'VEHICLE_EXISTS');
}

function newCode(prefix: string): string {
  return `${prefix}-${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 5).toUpperCase()}`;
}

export async function createVehicle(input: CreateVehicleInput, scope: StoreScope, actor: Actor) {
  const store = await resolveStore(input.homeStoreId, scope);
  const registration = input.registration || newCode('CYCLE');
  await assertRegistrationFree(registration);
  const today = new Date(Date.parse(`${todayIst()}T00:00:00Z`));
  try {
    const created = await Vehicle.create({
      id: newCode('VEH'),
      vehicleId: registration,
      type: input.type,
      fuelType: input.fuelType,
      mode: modeFor(input.type),
      ...store,
      capacityBags: input.capacityBags ?? null,
      capacityKg: input.capacityKg ?? null,
      status: 'active',
      pool: 'Hub',
      currentOdometerKm: input.odometerKm ?? 0,
      lastServiceDate: today,
      nextServiceDueDate: new Date(today.getTime() + SERVICE_INTERVAL_DAYS * DAY_MS),
      documents: {
        rcValidTill: dateOf(input.rcValidTill) ?? null,
        insuranceValidTill: dateOf(input.insuranceValidTill) ?? null,
        pucValidTill: dateOf(input.pucValidTill) ?? null,
      },
      notes: input.notes || null,
    });
    const row = toVehicleRow(created.toObject() as VehicleDoc);
    await audit(actor, 'vehicle_create', row.id, { registration: row.registration, type: row.type, mode: row.mode, homeStore: store.homeStoreCode, capacityBags: row.capacityBags });
    return row;
  } catch (err) {
    if ((err as { code?: number }).code === 11000) throw AppError.conflict(`${registration} is already in the fleet`, 'VEHICLE_EXISTS');
    throw err;
  }
}

async function loadVehicle(id: string, scope: StoreScope): Promise<VehicleDoc> {
  const v = await Vehicle.findById(id).lean() as VehicleDoc | null;
  if (!v) throw AppError.notFound('Vehicle', id);
  assertScope(scope, v.homeStoreId, v.homeStoreCode);
  return v;
}

function editable(v: VehicleDoc) {
  return {
    registration: v.vehicleId,
    type: v.type,
    fuelType: v.fuelType,
    homeStoreId: v.homeStoreId ?? null,
    capacityBags: v.capacityBags ?? null,
    capacityKg: v.capacityKg ?? null,
    rcValidTill: ymd(v.documents?.rcValidTill),
    insuranceValidTill: ymd(v.documents?.insuranceValidTill),
    pucValidTill: ymd(v.documents?.pucValidTill),
    odometerKm: v.currentOdometerKm ?? 0,
    notes: v.notes ?? '',
  };
}

export async function updateVehicle(id: string, input: UpdateVehicleInput, scope: StoreScope, actor: Actor) {
  const v = await loadVehicle(id, scope);
  if (v.status === 'retired') throw AppError.conflict('Retired vehicles cannot be edited', 'VEHICLE_RETIRED');
  if (new Date(v.updatedAt).toISOString() !== new Date(input.updatedAt).toISOString()) {
    throw AppError.conflict('This vehicle was changed by someone else. Reload and try again.', 'STALE_RECORD');
  }

  const before = editable(v);
  const { updatedAt: _ignored, ...patch } = input;
  const after: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(patch)) if (val !== undefined) after[k] = k === 'notes' ? String(val) : val;
  const changes = Object.fromEntries(
    Object.entries(after)
      .filter(([k, to]) => JSON.stringify(before[k as keyof typeof before] ?? null) !== JSON.stringify(to ?? null))
      .map(([k, to]) => [k, { from: before[k as keyof typeof before] ?? null, to }]),
  ) as Record<string, { from: unknown; to: unknown }>;
  if (!Object.keys(changes).length) throw new AppError('No changes to save', 400, 'NO_CHANGES');

  const merged = { ...before, ...after } as Record<string, unknown>;
  const issues = vehicleIssues({
    registration: merged.registration as string,
    type: merged.type as VehicleType,
    fuelType: merged.fuelType as string,
    capacityBags: (merged.capacityBags as number) ?? undefined,
    rcValidTill: (merged.rcValidTill as string) ?? undefined,
    insuranceValidTill: (merged.insuranceValidTill as string) ?? undefined,
  });
  if (issues.length) throw new AppError(issues[0]!.message, 422, 'VALIDATION_ERROR', { [issues[0]!.path]: issues[0]!.message });

  const onTrip = (await activeBatchByRegistration([v.vehicleId])).get(v.vehicleId);
  if (onTrip && (changes.registration || changes.homeStoreId || changes.type || changes.capacityBags)) {
    throw AppError.conflict(`Vehicle is on batch ${onTrip}. Change registration, store, type or capacity after it completes.`, 'VEHICLE_ON_TRIP');
  }
  if (changes.registration) await assertRegistrationFree(String(changes.registration.to), v._id);

  const $set: Record<string, unknown> = {};
  if (changes.registration) $set.vehicleId = changes.registration.to;
  if (changes.type) { $set.type = changes.type.to; $set.mode = modeFor(String(changes.type.to)); }
  if (changes.fuelType) $set.fuelType = changes.fuelType.to;
  if (changes.homeStoreId) Object.assign($set, await resolveStore(String(changes.homeStoreId.to), scope));
  if (changes.capacityBags) $set.capacityBags = changes.capacityBags.to;
  if (changes.capacityKg) $set.capacityKg = changes.capacityKg.to;
  if (changes.rcValidTill) $set['documents.rcValidTill'] = dateOf(String(changes.rcValidTill.to));
  if (changes.insuranceValidTill) $set['documents.insuranceValidTill'] = dateOf(String(changes.insuranceValidTill.to));
  if (changes.pucValidTill) $set['documents.pucValidTill'] = dateOf(String(changes.pucValidTill.to));
  if (changes.odometerKm) {
    if (Number(changes.odometerKm.to) < Number(changes.odometerKm.from)) throw AppError.badRequest('Odometer reading cannot go backwards');
    $set.currentOdometerKm = changes.odometerKm.to;
  }
  if (changes.notes) $set.notes = changes.notes.to || null;

  const updated = await Vehicle.findOneAndUpdate({ _id: v._id, updatedAt: v.updatedAt }, { $set }, { new: true }).lean() as VehicleDoc | null;
  if (!updated) throw AppError.conflict('This vehicle was changed by someone else. Reload and try again.', 'STALE_RECORD');
  await audit(actor, 'vehicle_update', String(v._id), { registration: updated.vehicleId, changes });
  return toVehicleRow(updated);
}

export async function retireVehicle(id: string, input: RetireVehicleInput, scope: StoreScope, actor: Actor) {
  const v = await loadVehicle(id, scope);
  if (v.status === 'retired') throw AppError.conflict('Vehicle is already retired', 'ALREADY_RETIRED');
  const onTrip = (await activeBatchByRegistration([v.vehicleId])).get(v.vehicleId);
  if (onTrip) throw AppError.conflict(`Vehicle is on batch ${onTrip}. Retire it after the batch completes.`, 'VEHICLE_ON_TRIP');

  const updated = await Vehicle.findOneAndUpdate(
    { _id: v._id, status: v.status },
    {
      $set: {
        status: 'retired',
        retiredAt: new Date(),
        retiredReason: `${input.reason}: ${input.note}`,
        retiredBy: actor.name,
        assignedRiderId: null,
        assignedRiderName: null,
      },
    },
    { new: true },
  ).lean() as VehicleDoc | null;
  if (!updated) throw AppError.conflict('Vehicle status changed meanwhile. Reload and try again.', 'STATUS_CHANGED');
  await audit(
    actor,
    'vehicle_retire',
    String(v._id),
    {
      registration: v.vehicleId,
      reason: input.reason,
      note: input.note,
      changes: { status: { from: v.status, to: 'retired' }, operator: { from: v.assignedRiderName ?? null, to: null } },
    },
    'warning',
  );
  return toVehicleRow(updated);
}

/** Vehicles a batch can use: not retired, not in service, in the caller's stores. */
export async function assignableVehicles(scope: StoreScope, storeId?: string) {
  const filter: Record<string, unknown> = { status: 'active', mode: 'bulk', ...scopeFilter(scope) };
  if (storeId) filter.homeStoreId = storeId;
  const docs = await Vehicle.find(filter).sort({ vehicleId: 1 }).lean() as VehicleDoc[];
  const busy = await activeBatchByRegistration(docs.map((d) => d.vehicleId));
  return docs.filter((d) => !busy.has(d.vehicleId)).map((d) => toVehicleRow(d));
}

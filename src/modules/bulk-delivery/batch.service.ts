import mongoose from 'mongoose';
import type { z } from 'zod';
import { Order, type IOrder } from '../orders/order.model';
import { Vehicle } from '../rider/rider.models';
import { PickerUser, PickerNotification } from '../picker/picker.models';
import { PickerBulkBatch, type IBulkBatchStop, type IPickerBulkBatch } from '../picker/picker.rider.models';
import { StoreInventory } from '../products/store-inventory.model';
import { pickerConfig } from '../picker/picker.config';
import { AppError } from '../../utils/AppError';
import { activeBatchByRegistration } from './fleet.service';
import {
  BATCHABLE_STATUSES,
  BATCH_STATUS_VIEW,
  CLOSED_ORDER,
  LAST_BATCHABLE_STAGE,
  PLANNING_STATUSES,
  RUN_STATUSES,
  assertFresh,
  assertScope,
  audit,
  bagsFor,
  clientOf,
  escapeRx,
  istTime,
  isDuplicateKey,
  nextSequence,
  notOnBatch,
  resolveDarkStore,
  stageOf,
  todayStartIst,
  unitsOf,
  type Actor,
  type StoreScope,
} from './ops.shared';
import { storeMap, toQueueRow } from './queue.service';
import type { CreateBatchInput, UpdateBatchInput, batchQuerySchema, loadQuerySchema } from './ops.validation';

type BatchDoc = IPickerBulkBatch & { _id: mongoose.Types.ObjectId };

function batchVehicleClass(type: string): 'auto' | 'van' | 'motorcycle' {
  const t = type.toLowerCase();
  if (t.includes('auto')) return 'auto';
  if (t.includes('bike') || t.includes('motor') || t.includes('scooter') || t.includes('cycle')) return 'motorcycle';
  return 'van';
}

export async function loadBatch(batchId: string, scope: StoreScope): Promise<BatchDoc> {
  const batch = (await PickerBulkBatch.findOne({ batchId, source: 'admin' })) as BatchDoc | null;
  if (!batch) throw AppError.notFound('Batch', batchId);
  assertScope(scope, batch.storeId, batch.storeCode);
  return batch;
}

export const batchLocked = (b: Pick<IPickerBulkBatch, 'status' | 'load'>) => Boolean(b.load) || !PLANNING_STATUSES.includes(b.status);

export function toBatchRow(b: IPickerBulkBatch & { updatedAt?: Date }) {
  const stops = [...(b.stops ?? [])].sort((x, y) => x.seq - y.seq);
  const view = BATCH_STATUS_VIEW[b.status] ?? { label: b.status, tone: 'grey' };
  const routeLive = b.route?.status === 'published';
  return {
    batchId: b.batchId,
    status: { key: b.status, label: b.status === 'assigned' && routeLive ? 'Route published' : view.label, tone: view.tone },
    store: { id: b.storeId ?? '', code: b.storeCode ?? '', name: b.storeName ?? '' },
    vehicle: { id: b.vehicleId ?? '', registration: b.vehicleRegistrationNumber ?? '', class: b.vehicleType },
    operator: { id: String(b.pickerId), name: b.operatorName ?? '' },
    orders: stops.map((s) => ({
      stopId: s.stopId,
      seq: s.seq,
      orderNumber: s.orderNumber,
      client: s.customerName,
      address: s.address,
      units: s.itemCount,
      bags: s.bags ?? bagsFor(s.itemCount),
      status: s.status,
      deliveredAt: s.deliveredAt ?? null,
      failedAt: s.failedAt ?? null,
    })),
    totals: {
      stops: stops.length,
      bags: stops.reduce((s, x) => s + (x.bags ?? bagsFor(x.itemCount)), 0),
      units: stops.reduce((s, x) => s + (x.itemCount || 0), 0),
      delivered: stops.filter((s) => s.status === 'delivered').length,
      failed: stops.filter((s) => s.status === 'failed').length,
      pending: stops.filter((s) => s.status === 'pending').length,
      distanceKm: b.totalDistanceKm ?? null,
      estimatedMinutes: b.estimatedMinutes ?? null,
    },
    route: b.route
      ? {
          routeId: b.route.routeId,
          version: b.route.version,
          status: b.route.status,
          publishedVersion: b.route.publishedVersion ?? null,
          plannedStartAt: b.route.plannedStartAt,
          plannedStart: istTime(b.route.plannedStartAt),
        }
      : null,
    load: b.load ? { confirmedAt: b.load.confirmedAt, confirmedBy: b.load.confirmedBy, bags: b.load.bags, units: b.load.units } : null,
    notes: b.notes ?? '',
    assignedAt: b.assignedAt,
    startedAt: b.startedAt ?? null,
    completedAt: b.completedAt ?? null,
    locked: batchLocked(b) || b.source === 'cluster',
    updatedAt: new Date(b.updatedAt ?? Date.now()).toISOString(),
  };
}

// ─── Eligibility ──────────────────────────────────────────────────────────────

async function checkVehicle(vehicleId: string, storeId: string, exceptBatchId?: string) {
  const v = (await Vehicle.findById(vehicleId).lean()) as {
    _id: mongoose.Types.ObjectId; vehicleId: string; type: string; status: string; mode?: string; homeStoreId?: string; capacityBags?: number | null;
  } | null;
  if (v) {
    if (v.status !== 'active') throw AppError.conflict(`${v.vehicleId} is not available (${v.status})`, 'VEHICLE_UNAVAILABLE');
    if (v.homeStoreId && v.homeStoreId !== storeId) throw AppError.conflict(`${v.vehicleId} belongs to another dark store`, 'VEHICLE_STORE_MISMATCH');
    const busy = (await activeBatchByRegistration([v.vehicleId])).get(v.vehicleId);
    if (busy && busy !== exceptBatchId) throw AppError.conflict(`${v.vehicleId} is already on batch ${busy}`, 'VEHICLE_BUSY');
    return v;
  }
  const rider = (await PickerUser.findOne({ _id: vehicleId, workforceRole: 'rider' })
    .select('name status vehicleType vehicleRegistrationNumber')
    .lean()) as { _id: mongoose.Types.ObjectId; name?: string; status?: string; vehicleType?: string; vehicleRegistrationNumber?: string } | null;
  if (!rider) throw AppError.badRequest('Vehicle not found', [{ field: 'vehicleId', message: 'Choose a fleet vehicle or a rider' }]);
  if (rider.status !== 'ACTIVE') throw AppError.conflict(`${rider.name || 'Rider'} is not active`, 'VEHICLE_UNAVAILABLE');
  const registration = rider.vehicleRegistrationNumber?.trim() || `${rider.name || 'Rider'} · own vehicle`;
  const busy = (await activeBatchByRegistration([registration])).get(registration);
  if (busy && busy !== exceptBatchId) throw AppError.conflict(`${registration} is already on batch ${busy}`, 'VEHICLE_BUSY');
  return {
    _id: rider._id,
    vehicleId: registration,
    type: rider.vehicleType || 'Motorbike (Gas)',
    status: 'active',
    homeStoreId: storeId,
    capacityBags: null as number | null,
  };
}

async function checkOperator(operatorId: string, exceptBatchId?: string) {
  const op = (await PickerUser.findById(operatorId)
    .select('name status workforceRole activeBatchId activeOrderId')
    .lean()) as {
    _id: mongoose.Types.ObjectId; name?: string; status?: string; workforceRole?: string;
    activeBatchId?: string | null; activeOrderId?: string | null;
  } | null;
  if (!op || op.workforceRole !== 'rider') {
    throw AppError.badRequest('Operator not found', [{ field: 'operatorId', message: 'Choose an active rider' }]);
  }
  if (op.status !== 'ACTIVE') throw AppError.conflict(`${op.name || 'Operator'} is not active`, 'OPERATOR_INACTIVE');
  if (op.activeBatchId && op.activeBatchId !== exceptBatchId) throw AppError.conflict(`${op.name || 'Operator'} is on batch ${op.activeBatchId}`, 'OPERATOR_BUSY');
  if (op.activeOrderId) throw AppError.conflict(`${op.name || 'Operator'} is delivering another order`, 'OPERATOR_BUSY');
  return op;
}

async function checkOrders(orderNumbers: string[], storeId: string, batchId?: string): Promise<IOrder[]> {
  const docs = await Order.find({ orderNumber: { $in: orderNumbers } });
  const byNumber = new Map(docs.map((d) => [d.orderNumber, d]));
  const problems: { field: string; message: string }[] = [];
  for (const n of orderNumbers) {
    const o = byNumber.get(n);
    const stage = o ? stageOf(o) : 0;
    if (!o) problems.push({ field: n, message: 'not found' });
    else if (String(o.storeId ?? '') !== storeId) problems.push({ field: n, message: 'fulfilled by another store' });
    else if (CLOSED_ORDER.includes(o.status) || !BATCHABLE_STATUSES.includes(o.status)) problems.push({ field: n, message: o.status });
    else if (o.bulkHold) problems.push({ field: n, message: 'on hold' });
    else if (stage > LAST_BATCHABLE_STAGE) problems.push({ field: n, message: 'already dispatched' });
    else if (o.bulkBatchId && o.bulkBatchId !== batchId) problems.push({ field: n, message: `on batch ${o.bulkBatchId}` });
  }
  if (problems.length) {
    throw new AppError(`Can't batch ${problems.map((p) => `${p.field} (${p.message})`).join(', ')}`, 409, 'ORDER_UNAVAILABLE', problems);
  }
  return orderNumbers.map((n) => byNumber.get(n)!);
}

function assertCapacity(capacityBags: number | null | undefined, orders: IOrder[], registration: string) {
  const bags = orders.reduce((s, o) => s + bagsFor(unitsOf(o)), 0);
  if (capacityBags && bags > capacityBags) {
    throw AppError.conflict(`${bags} bags won't fit ${registration} (capacity ${capacityBags})`, 'OVER_CAPACITY');
  }
  return bags;
}

function stopFor(o: IOrder, stopId: string, seq: number): IBulkBatchStop {
  const units = unitsOf(o);
  const cod = o.paymentStatus !== 'paid' && (o.paymentStatus === 'cod_pending' || o.paymentMethod?.methodType === 'cash');
  return {
    stopId,
    seq,
    orderId: o._id as mongoose.Types.ObjectId,
    orderNumber: o.orderNumber,
    customerName: clientOf(o),
    address: o.adminFulfillment?.addressText || o.deliveryAddress?.line1 || '',
    latitude: o.deliveryAddress?.latitude,
    longitude: o.deliveryAddress?.longitude,
    phone: o.customerPhone,
    bagCode: `BD${String(seq + 1).padStart(2, '0')}`,
    bagLoaded: false,
    itemCount: units,
    bags: bagsFor(units),
    status: 'pending',
    phase: 'to_nav',
    returnToHub: false,
    paymentMode: cod ? 'cod' : 'prepaid',
    codAmount: cod ? Math.max(0, Math.round((o.totalBill || 0) - (o.onlineAmountDue || 0))) : undefined,
    requiresOtp: false,
    payout: pickerConfig.bulkStopPayout,
  } as IBulkBatchStop;
}

/** Keeps existing stops (and their ids) for orders that stay; new orders get fresh stop ids. */
function rebuildStops(existing: IBulkBatchStop[], orders: IOrder[]): IBulkBatchStop[] {
  const byNumber = new Map(existing.map((s) => [s.orderNumber, s]));
  let next = existing.reduce((m, s) => Math.max(m, Number(s.stopId.replace(/\D/g, '')) || 0), 0);
  return orders.map((o, seq) => {
    const kept = byNumber.get(o.orderNumber);
    if (kept) return { ...(kept as unknown as { toObject?: () => IBulkBatchStop }).toObject?.() ?? kept, seq, bagCode: `BD${String(seq + 1).padStart(2, '0')}` } as IBulkBatchStop;
    next += 1;
    return stopFor(o, `st_${next}`, seq);
  });
}

// ─── Claims (with rollback) ───────────────────────────────────────────────────

async function claimOperator(operatorId: string, batchId: string) {
  const res = await PickerUser.updateOne(
    { _id: operatorId, $or: [{ activeBatchId: null }, { activeBatchId: '' }, { activeBatchId: { $exists: false } }] },
    { $set: { activeBatchId: batchId } },
  );
  if (res.modifiedCount !== 1) throw AppError.conflict('The operator was just given another batch. Choose someone else.', 'OPERATOR_BUSY');
}

async function releaseOperator(operatorId: string, batchId: string) {
  await PickerUser.updateOne({ _id: operatorId, activeBatchId: batchId }, { $set: { activeBatchId: null } });
}

async function claimOrders(orders: IOrder[], batchId: string, operator: { id: string; name: string }, by: string) {
  const claimed: mongoose.Types.ObjectId[] = [];
  for (const o of orders) {
    const res = await Order.updateOne(
      { _id: o._id, bulkHold: null, status: { $nin: CLOSED_ORDER }, ...notOnBatch },
      {
        $set: { bulkBatchId: batchId, riderId: operator.id, 'adminFulfillment.riderName': operator.name },
        $push: { timeline: { status: o.status, timestamp: new Date(), note: `Added to batch ${batchId} · ${operator.name}`, actor: by } },
      },
    );
    if (res.modifiedCount !== 1) {
      await releaseOrders(claimed, batchId, by, 'Batch planning rolled back');
      throw AppError.conflict(`${o.orderNumber} was just changed (held, batched or cancelled). Reload and try again.`, 'ORDER_UNAVAILABLE');
    }
    claimed.push(o._id as mongoose.Types.ObjectId);
  }
  await Order.updateMany({ _id: { $in: claimed }, 'adminFulfillment.stage': 5 }, { $set: { 'adminFulfillment.stage': 6 } });
}

export async function releaseOrders(ids: mongoose.Types.ObjectId[], batchId: string, by: string, note: string) {
  if (!ids.length) return;
  await Order.updateMany({ _id: { $in: ids }, bulkBatchId: batchId, 'adminFulfillment.stage': 6 }, { $set: { 'adminFulfillment.stage': 5 } });
  await Order.updateMany(
    { _id: { $in: ids }, bulkBatchId: batchId },
    {
      $set: { bulkBatchId: null, riderId: null, 'adminFulfillment.riderName': '' },
      $push: { timeline: { status: 'getting-packed', timestamp: new Date(), note: `${note} · removed from ${batchId}`, actor: by } },
    },
  );
}

// ─── Queries ──────────────────────────────────────────────────────────────────

function adminBatchFilter(scope: StoreScope): Record<string, unknown> {
  return scope === null ? {} : { storeId: { $in: scope } };
}

export async function listBatches(query: z.infer<typeof batchQuerySchema>, scope: StoreScope) {
  const base = adminBatchFilter(scope);
  if (query.storeId) {
    assertScope(scope, query.storeId);
    base.storeId = query.storeId;
  }
  const tabs: Record<string, Record<string, unknown>> = {
    planned: { status: { $in: [...PLANNING_STATUSES, 'ready'] } },
    active: { status: { $in: RUN_STATUSES } },
    completed: { status: 'completed' },
  };
  const filter: Record<string, unknown> = { ...base, ...tabs[query.tab] };
  if (query.q) {
    const rx = escapeRx(query.q);
    filter.$or = [{ batchId: rx }, { vehicleRegistrationNumber: rx }, { operatorName: rx }, { 'stops.orderNumber': rx }, { 'stops.customerName': rx }];
  }
  const today = todayStartIst();
  const [docs, total, planned, active, completedToday, onBatches] = await Promise.all([
    PickerBulkBatch.find(filter).sort({ assignedAt: -1 }).skip((query.page - 1) * query.limit).limit(query.limit).lean(),
    PickerBulkBatch.countDocuments(filter),
    PickerBulkBatch.countDocuments({ ...base, ...tabs.planned }),
    PickerBulkBatch.countDocuments({ ...base, ...tabs.active }),
    PickerBulkBatch.countDocuments({ ...base, status: 'completed', completedAt: { $gte: today } }),
    PickerBulkBatch.aggregate<{ n: number }>([
      { $match: { ...base, status: { $in: [...PLANNING_STATUSES, 'ready', ...RUN_STATUSES] } } },
      { $project: { n: { $size: '$stops' } } },
      { $group: { _id: null, n: { $sum: '$n' } } },
    ]),
  ]);
  return {
    rows: (docs as unknown as IPickerBulkBatch[]).map(toBatchRow),
    total,
    page: query.page,
    limit: query.limit,
    kpis: { planned, active, completedToday, ordersOnBatches: onBatches[0]?.n ?? 0 },
  };
}

/** Candidates for the create/edit dialog at one store. */
export async function batchOptions(storeId: string, scope: StoreScope, batchId?: string) {
  const store = await resolveDarkStore(storeId, scope);
  const storeMatch = { $in: [new mongoose.Types.ObjectId(store.id), store.id] };
  const riderSelect = 'name uniqueId phone activeBatchId activeOrderId vehicleType vehicleRegistrationNumber currentLocationId storeId shiftWindow';
  const atStore = await PickerUser.find({
    workforceRole: 'rider',
    status: 'ACTIVE',
    $or: [{ storeId: store.id }, { currentLocationId: { $in: [store.id, store.code] } }],
  }).select(riderSelect).sort({ name: 1 }).lean();
  const operators = atStore.length
    ? atStore
    : await PickerUser.find({ workforceRole: 'rider', status: 'ACTIVE' }).select(riderSelect).sort({ name: 1 }).limit(50).lean();
  const [orders, vehicles] = await Promise.all([
    Order.find({
      storeId: storeMatch,
      status: { $in: BATCHABLE_STATUSES },
      bulkHold: null,
      ...notOnBatch,
    }).sort({ createdAt: -1 }).limit(200),
    Vehicle.find({ status: 'active', homeStoreId: store.id }).sort({ vehicleId: 1 }).lean(),
  ]);
  const fleet = vehicles as unknown as Array<{ _id: unknown; vehicleId: string; type: string; capacityBags?: number | null }>;
  const riderVehicles = fleet.length
    ? []
    : (operators as Array<{ _id: unknown; name?: string; vehicleType?: string; vehicleRegistrationNumber?: string }>).map((op) => ({
        _id: op._id,
        vehicleId: op.vehicleRegistrationNumber?.trim() || `${op.name || 'Rider'} · own vehicle`,
        type: op.vehicleType || 'Bike',
        capacityBags: null as number | null,
      }));
  const vehicleRows = fleet.length ? fleet : riderVehicles;
  const busy = await activeBatchByRegistration(vehicleRows.map((v) => v.vehicleId));
  const stores = await storeMap([store.id]);
  return {
    store: { id: store.id, code: store.code, name: store.name },
    orders: orders.map((o) => toQueueRow(o, stores)),
    vehicles: vehicleRows.map((v) => {
      const onBatch = busy.get(v.vehicleId);
      return { id: String(v._id), registration: v.vehicleId, type: v.type, capacityBags: v.capacityBags ?? null, busy: onBatch && onBatch !== batchId ? onBatch : null };
    }),
    operators: (operators as Array<{
      _id: unknown; name?: string; uniqueId?: string; activeBatchId?: string | null; activeOrderId?: string | null;
      shiftWindow?: { start?: string; end?: string };
    }>).map((op) => {
      const onBatch = op.activeBatchId && op.activeBatchId !== batchId ? op.activeBatchId : null;
      return {
        id: String(op._id),
        name: op.name || 'Operator',
        code: op.uniqueId ?? '',
        shift: op.shiftWindow?.start && op.shiftWindow?.end ? `${op.shiftWindow.start}–${op.shiftWindow.end}` : '',
        unavailable: onBatch ? `On ${onBatch}` : op.activeOrderId ? 'On a delivery' : null,
      };
    }),
  };
}

// ─── Create / edit / delete ───────────────────────────────────────────────────

export async function createBatch(input: CreateBatchInput, scope: StoreScope, actor: Actor) {
  const store = await resolveDarkStore(input.storeId, scope);
  const vehicle = await checkVehicle(input.vehicleId, store.id);
  const operator = await checkOperator(input.operatorId);
  const orders = await checkOrders(input.orderNumbers, store.id);
  const bags = assertCapacity(vehicle.capacityBags, orders, vehicle.vehicleId);
  const operatorRef = { id: String(operator._id), name: operator.name || 'Operator' };

  let batch: BatchDoc | null = null;
  for (let attempt = 0; attempt < 3 && !batch; attempt++) {
    try {
      batch = (await PickerBulkBatch.create({
        batchId: await nextSequence(PickerBulkBatch, 'batchId', 'BTH', 5500),
        source: 'admin',
        pickerId: operator._id,
        storeId: store.id,
        storeCode: store.code,
        storeName: store.name,
        hubKey: store.code,
        hubName: store.name,
        hubLatitude: store.latitude,
        hubLongitude: store.longitude,
        vehicleId: String(vehicle._id),
        vehicleType: batchVehicleClass(vehicle.type),
        vehicleRegistrationNumber: vehicle.vehicleId,
        operatorName: operatorRef.name,
        status: 'assigned',
        stops: orders.map((o, i) => stopFor(o, `st_${i + 1}`, i)),
        currentStopId: 'st_1',
        earnings: { total: pickerConfig.bulkBatchBasePayout + orders.length * pickerConfig.bulkStopPayout, base: pickerConfig.bulkBatchBasePayout, perStop: pickerConfig.bulkStopPayout },
        assignedAt: new Date(),
        notes: input.notes || '',
        createdBy: actor.name,
      })) as BatchDoc;
    } catch (err) {
      if (!isDuplicateKey(err) || attempt === 2) throw err;
    }
  }
  const created = batch!;
  try {
    await claimOperator(operatorRef.id, created.batchId);
    try {
      await claimOrders(orders, created.batchId, operatorRef, actor.name);
    } catch (err) {
      await releaseOperator(operatorRef.id, created.batchId);
      throw err;
    }
    const clash = await PickerBulkBatch.countDocuments({ vehicleRegistrationNumber: vehicle.vehicleId, status: { $in: [...PLANNING_STATUSES, 'ready', ...RUN_STATUSES] } });
    if (clash > 1) {
      await releaseOrders(orders.map((o) => o._id as mongoose.Types.ObjectId), created.batchId, actor.name, 'Batch planning rolled back');
      await releaseOperator(operatorRef.id, created.batchId);
      throw AppError.conflict(`${vehicle.vehicleId} was just put on another batch`, 'VEHICLE_BUSY');
    }
  } catch (err) {
    await PickerBulkBatch.deleteOne({ _id: created._id });
    throw err;
  }

  await audit('bd-batches', actor, 'bulk_batch_create', 'BulkBatch', created.batchId, {
    store: store.code,
    vehicle: vehicle.vehicleId,
    operator: operatorRef.name,
    orders: input.orderNumbers,
    bags,
  });
  return toBatchRow((await PickerBulkBatch.findById(created._id).lean()) as unknown as IPickerBulkBatch);
}

export async function updateBatch(batchId: string, input: UpdateBatchInput, scope: StoreScope, actor: Actor) {
  const batch = await loadBatch(batchId, scope);
  if (batch.load) throw AppError.conflict(`${batchId} is loaded. The load plan is locked.`, 'LOAD_CONFIRMED');
  if (!PLANNING_STATUSES.includes(batch.status)) throw AppError.conflict(`${batchId} is ${batch.status}; it can no longer be edited`, 'BATCH_LOCKED');
  assertFresh(batch.updatedAt, input.updatedAt, 'batch');
  const storeId = batch.storeId!;
  const currentOrders = [...batch.stops].sort((a, b) => a.seq - b.seq).map((s) => s.orderNumber);

  const before = { vehicleId: batch.vehicleId, operatorId: String(batch.pickerId), orderNumbers: currentOrders, notes: batch.notes ?? '' };
  const after = { vehicleId: input.vehicleId, operatorId: input.operatorId, orderNumbers: input.orderNumbers, notes: input.notes };
  const changed = Object.fromEntries(
    Object.entries(after).filter(([k, v]) => v !== undefined && JSON.stringify(v) !== JSON.stringify(before[k as keyof typeof before])),
  ) as Partial<typeof after>;
  if (!Object.keys(changed).length) throw new AppError('No changes to save', 400, 'NO_CHANGES');

  const vehicle = await checkVehicle(changed.vehicleId ?? batch.vehicleId!, storeId, batchId);
  const operator = changed.operatorId ? await checkOperator(changed.operatorId, batchId) : null;
  const nextNumbers = changed.orderNumbers ?? currentOrders;
  const orders = await checkOrders(nextNumbers, storeId, batchId);
  assertCapacity(vehicle.capacityBags, orders, vehicle.vehicleId);

  const added = orders.filter((o) => !currentOrders.includes(o.orderNumber));
  const removed = batch.stops.filter((s) => !nextNumbers.includes(s.orderNumber));
  const operatorRef = operator ? { id: String(operator._id), name: operator.name || 'Operator' } : { id: String(batch.pickerId), name: batch.operatorName ?? '' };

  if (operator) await claimOperator(operatorRef.id, batchId);
  try {
    await claimOrders(added, batchId, operatorRef, actor.name);
  } catch (err) {
    if (operator) await releaseOperator(operatorRef.id, batchId);
    throw err;
  }

  const $set: Record<string, unknown> = {};
  if (changed.vehicleId) {
    Object.assign($set, { vehicleId: String(vehicle._id), vehicleRegistrationNumber: vehicle.vehicleId, vehicleType: batchVehicleClass(vehicle.type) });
  }
  if (operator) Object.assign($set, { pickerId: operator._id, operatorName: operatorRef.name });
  if (changed.notes !== undefined) $set.notes = changed.notes;
  if (changed.orderNumbers) {
    const stops = rebuildStops(batch.stops, orders);
    $set.stops = stops;
    $set.currentStopId = stops[0]?.stopId ?? null;
    $set['earnings.total'] = pickerConfig.bulkBatchBasePayout + stops.length * pickerConfig.bulkStopPayout;
  }
  // Any change to a published route's inputs opens a new draft version; the driver keeps the live one until it is republished.
  let routeVersion: { from: number; to: number } | null = null;
  if (batch.route && (changed.orderNumbers || operator || changed.vehicleId)) {
    const seq = batch.route.sequence.filter((n) => nextNumbers.includes(n));
    for (const n of nextNumbers) if (!seq.includes(n)) seq.push(n);
    $set['route.sequence'] = seq;
    if (batch.route.status === 'published') {
      routeVersion = { from: batch.route.version, to: batch.route.version + 1 };
      $set['route.version'] = routeVersion.to;
      $set['route.status'] = 'draft';
    }
  }

  const saved = await PickerBulkBatch.findOneAndUpdate({ _id: batch._id, updatedAt: batch.updatedAt, load: null }, { $set }, { new: true }).lean();
  if (!saved) {
    await releaseOrders(added.map((o) => o._id as mongoose.Types.ObjectId), batchId, actor.name, 'Batch edit rolled back');
    if (operator) await releaseOperator(operatorRef.id, batchId);
    throw AppError.conflict('This batch was changed by someone else. Reload and try again.', 'STALE_RECORD');
  }

  await releaseOrders(removed.map((s) => s.orderId), batchId, actor.name, 'Batch edited');
  if (operator) {
    await releaseOperator(String(batch.pickerId), batchId);
    await Order.updateMany(
      { bulkBatchId: batchId },
      { $set: { riderId: operatorRef.id, 'adminFulfillment.riderName': operatorRef.name } },
    );
  }

  const changes: Record<string, { from: unknown; to: unknown }> = {};
  if (changed.vehicleId) changes.vehicle = { from: batch.vehicleRegistrationNumber, to: vehicle.vehicleId };
  if (operator) changes.operator = { from: batch.operatorName, to: operatorRef.name };
  if (changed.orderNumbers) changes.orders = { from: currentOrders, to: nextNumbers };
  if (changed.notes !== undefined) changes.notes = { from: batch.notes ?? '', to: changed.notes };
  if (routeVersion) changes.routeVersion = routeVersion;
  await audit('bd-batches', actor, 'bulk_batch_update', 'BulkBatch', batchId, { changes });
  return toBatchRow(saved as unknown as IPickerBulkBatch);
}

export async function deleteBatch(batchId: string, scope: StoreScope, actor: Actor) {
  const batch = await loadBatch(batchId, scope);
  if (batch.load) throw AppError.conflict(`${batchId} is loaded and can't be deleted`, 'LOAD_CONFIRMED');
  if (!PLANNING_STATUSES.includes(batch.status)) throw AppError.conflict(`${batchId} is ${batch.status} and can't be deleted`, 'BATCH_LOCKED');
  const removed = await PickerBulkBatch.findOneAndDelete({ _id: batch._id, status: { $in: PLANNING_STATUSES }, load: null });
  if (!removed) throw AppError.conflict('This batch changed meanwhile. Reload and try again.', 'STALE_RECORD');

  await releaseOrders(batch.stops.map((s) => s.orderId), batchId, actor.name, 'Batch deleted');
  await releaseOperator(String(batch.pickerId), batchId);
  if (batch.route?.publishedVersion) {
    await PickerNotification.create({
      userId: batch.pickerId,
      type: 'bulk.batch_cancelled',
      title: `Batch ${batchId} cancelled`,
      body: 'This run was removed by dispatch. Check with your store before leaving.',
      data: { batchId },
    });
  }
  await audit('bd-batches', actor, 'bulk_batch_delete', 'BulkBatch', batchId, {
    store: batch.storeCode,
    vehicle: batch.vehicleRegistrationNumber,
    operator: batch.operatorName,
    orders: batch.stops.map((s) => s.orderNumber),
    route: batch.route?.routeId ?? null,
  }, 'warning');
  return { batchId, deleted: true, releasedOrders: batch.stops.length };
}

// ─── Load planning ────────────────────────────────────────────────────────────

export async function listLoadPlans(query: z.infer<typeof loadQuerySchema>, scope: StoreScope) {
  const base = adminBatchFilter(scope);
  const weekAgo = new Date(Date.now() - 7 * 86_400_000);
  const tabs: Record<string, Record<string, unknown>> = {
    to_load: { status: { $in: PLANNING_STATUSES }, load: null },
    loaded: { status: 'ready' },
    dispatched: { status: { $in: [...RUN_STATUSES, 'completed'] }, 'load.confirmedAt': { $gte: weekAgo } },
  };
  const filter: Record<string, unknown> = { ...base, ...tabs[query.tab] };
  if (query.q) {
    const rx = escapeRx(query.q);
    filter.$or = [{ batchId: rx }, { vehicleRegistrationNumber: rx }, { operatorName: rx }, { 'stops.orderNumber': rx }];
  }
  const [docs, total, toLoad, loaded, loadedToday] = await Promise.all([
    PickerBulkBatch.find(filter).sort({ assignedAt: -1 }).skip((query.page - 1) * query.limit).limit(query.limit).lean(),
    PickerBulkBatch.countDocuments(filter),
    PickerBulkBatch.countDocuments({ ...base, ...tabs.to_load }),
    PickerBulkBatch.countDocuments({ ...base, ...tabs.loaded }),
    PickerBulkBatch.countDocuments({ ...base, 'load.confirmedAt': { $gte: todayStartIst() } }),
  ]);
  const batches = docs as unknown as IPickerBulkBatch[];
  const orderIds = batches.flatMap((b) => b.stops.map((s) => s.orderId));
  const vehicleIds = batches.map((b) => b.vehicleId).filter((v): v is string => !!v && mongoose.isValidObjectId(v));
  const [orders, vehicles] = await Promise.all([
    Order.find({ _id: { $in: orderIds } }).select('orderNumber adminFulfillment.stage bulkHold status').lean(),
    Vehicle.find({ _id: { $in: vehicleIds } }).select('capacityBags status').lean(),
  ]);
  const orderState = new Map(orders.map((o) => [String(o._id), o]));
  const capacity = new Map((vehicles as Array<{ _id: unknown; capacityBags?: number | null; status: string }>).map((v) => [String(v._id), v]));
  const rows = batches.map((b) => {
    const row = toBatchRow(b);
    const notReady = b.stops
      .map((s) => ({ stop: s, o: orderState.get(String(s.orderId)) as (IOrder & { status: string; bulkHold?: unknown }) | undefined }))
      .filter(({ o }) => !o || CLOSED_ORDER.includes(o.status) || o.bulkHold)
      .map(({ stop, o }) => ({
        orderNumber: stop.orderNumber,
        reason: !o ? 'missing' : CLOSED_ORDER.includes(o.status) ? o.status : 'on hold',
      }));
    const v = b.vehicleId ? capacity.get(b.vehicleId) : undefined;
    const ownVehicle = !v && Boolean(b.vehicleRegistrationNumber);
    const vehicleAvailable = ownVehicle || v?.status === 'active';
    return {
      ...row,
      capacityBags: v?.capacityBags ?? null,
      vehicleAvailable,
      notReady,
      canConfirm: !row.locked && !b.load && PLANNING_STATUSES.includes(b.status) && notReady.length === 0 && vehicleAvailable,
    };
  });
  return { rows, total, page: query.page, limit: query.limit, kpis: { toLoad, loaded, loadedToday } };
}

type Line = { storeId: mongoose.Types.ObjectId; productId: mongoose.Types.ObjectId; qty: number; sku: string };

async function consumeLines(lines: Line[]): Promise<Line[]> {
  const done: Line[] = [];
  for (const l of lines) {
    const res = await StoreInventory.updateOne(
      { storeId: l.storeId, productId: l.productId, quantity: { $gte: l.qty }, reservedQty: { $gte: l.qty } },
      { $inc: { quantity: -l.qty, reservedQty: -l.qty } },
    );
    if (res.modifiedCount !== 1) {
      await restoreLines(done);
      throw AppError.conflict(`Store stock for ${l.sku} no longer covers this load. Recount before loading.`, 'STOCK_MISMATCH');
    }
    done.push(l);
  }
  return done;
}

async function restoreLines(lines: Line[]) {
  for (const l of lines) await StoreInventory.updateOne({ storeId: l.storeId, productId: l.productId }, { $inc: { quantity: l.qty, reservedQty: l.qty } });
}

/** Locks the batch: bags loaded, reserved stock leaves store inventory, orders move to Rider Assigned. */
export async function confirmLoad(batchId: string, scope: StoreScope, actor: Actor) {
  const batch = await loadBatch(batchId, scope);
  if (batch.load) throw AppError.conflict(`${batchId} is already loaded`, 'LOAD_CONFIRMED');
  if (!PLANNING_STATUSES.includes(batch.status)) throw AppError.conflict(`${batchId} is ${batch.status}`, 'BATCH_LOCKED');
  const vehicle = (await Vehicle.findById(batch.vehicleId).select('status vehicleId capacityBags').lean()) as { status: string; vehicleId: string; capacityBags?: number | null } | null;
  if (vehicle && vehicle.status !== 'active') throw AppError.conflict(`${batch.vehicleRegistrationNumber} is not available`, 'VEHICLE_UNAVAILABLE');
  if (!vehicle && !batch.vehicleRegistrationNumber) throw AppError.conflict('This batch has no vehicle', 'VEHICLE_UNAVAILABLE');

  const orders = await Order.find({ _id: { $in: batch.stops.map((s) => s.orderId) } });
  const notReady = batch.stops.filter((s) => {
    const o = orders.find((x) => String(x._id) === String(s.orderId));
    return !o || CLOSED_ORDER.includes(o.status) || o.bulkHold;
  });
  if (notReady.length) {
    throw new AppError(`Can't load: ${notReady.map((s) => s.orderNumber).join(', ')}`, 409, 'ORDERS_NOT_READY', notReady.map((s) => ({ field: s.orderNumber, message: 'not ready' })));
  }
  const bags = assertCapacity(vehicle?.capacityBags, orders, batch.vehicleRegistrationNumber || 'vehicle');
  const units = orders.reduce((s, o) => s + unitsOf(o), 0);

  // Flip each reservation before touching stock so a concurrent cancel can't release it twice.
  const flipped: IOrder[] = [];
  const consumed: Line[] = [];
  try {
    for (const o of orders) {
      const res = await Order.updateOne({ _id: o._id, bulkStockReserved: true }, { $set: { bulkStockReserved: false } });
      if (res.modifiedCount !== 1) continue;
      flipped.push(o);
      const storeId = new mongoose.Types.ObjectId(String(o.storeId));
      const lines = o.items
        .filter((i) => i.productId)
        .map((i) => ({ storeId, productId: new mongoose.Types.ObjectId(String(i.productId)), qty: Number(i.quantity) || 0, sku: String(i.variantId || i.productName || '') }))
        .filter((l) => l.qty > 0);
      consumed.push(...(await consumeLines(lines)));
    }
  } catch (err) {
    await restoreLines(consumed);
    if (flipped.length) await Order.updateMany({ _id: { $in: flipped.map((o) => o._id) } }, { $set: { bulkStockReserved: true } });
    throw err;
  }

  const now = new Date();
  const loadedStops = batch.stops.map((s) => ({ ...(s as unknown as { toObject: () => IBulkBatchStop }).toObject(), bagLoaded: true, bagLoadedAt: now, bagScanMethod: 'manual' }));
  const saved = await PickerBulkBatch.findOneAndUpdate(
    { _id: batch._id, updatedAt: batch.updatedAt, load: null, status: { $in: PLANNING_STATUSES } },
    { $set: { status: 'ready', stops: loadedStops, load: { confirmedAt: now, confirmedBy: actor.name, bags, units } } },
    { new: true },
  ).lean();
  if (!saved) {
    await restoreLines(consumed);
    if (flipped.length) await Order.updateMany({ _id: { $in: flipped.map((o) => o._id) } }, { $set: { bulkStockReserved: true } });
    throw AppError.conflict('This batch was changed by someone else. Reload and try again.', 'STALE_RECORD');
  }

  const ids = orders.map((o) => o._id);
  await Order.updateMany({ _id: { $in: ids }, 'adminFulfillment.stage': { $lt: 6 } }, { $set: { 'adminFulfillment.stage': 6 } });
  await Order.updateMany(
    { _id: { $in: ids } },
    { $set: { stockConsumedAt: now }, $push: { timeline: { status: 'getting-packed', timestamp: now, note: `Loaded on ${batchId} · ${batch.vehicleRegistrationNumber}`, actor: actor.name } } },
  );
  await PickerNotification.create({
    userId: batch.pickerId,
    type: 'bulk.batch_loaded',
    title: `${batchId} is loaded`,
    body: `${bags} bags on ${batch.vehicleRegistrationNumber}. Start the run from the app when you leave.`,
    data: { batchId },
  });
  await audit('bulk-dispatch', actor, 'load_plan_confirm', 'BulkBatch', batchId, {
    changes: { status: { from: batch.status, to: 'ready' } },
    bags,
    units,
    stock: consumed.map((l) => ({ sku: l.sku, qty: l.qty })),
    ordersWithoutReservation: orders.filter((o) => !flipped.includes(o)).map((o) => o.orderNumber),
  });
  return toBatchRow(saved as unknown as IPickerBulkBatch);
}

/** Sends a loaded batch out so its stops can be confirmed on the run sheet. */
export async function dispatchBatch(batchId: string, scope: StoreScope, actor: Actor) {
  const batch = await loadBatch(batchId, scope);
  if (!batch.load) throw AppError.conflict(`Confirm the load for ${batchId} before sending it out`, 'LOAD_NOT_CONFIRMED');
  if (batch.status !== 'ready') throw AppError.conflict(`${batchId} is ${batch.status}`, 'BATCH_LOCKED');
  const now = new Date();
  const saved = await PickerBulkBatch.findOneAndUpdate(
    { _id: batch._id, status: 'ready', load: { $ne: null } },
    { $set: { status: 'dispatched', startedAt: now } },
    { new: true },
  ).lean();
  if (!saved) throw AppError.conflict('This batch was changed by someone else. Reload and try again.', 'STALE_RECORD');
  const ids = batch.stops.map((s) => s.orderId);
  await Order.updateMany(
    { _id: { $in: ids }, status: { $nin: CLOSED_ORDER } },
    {
      $set: { status: 'on-the-way', riderStage: 'picked_up', 'adminFulfillment.stage': 7 },
      $push: { timeline: { status: 'on-the-way', timestamp: now, note: `Dispatched on ${batchId} · ${batch.vehicleRegistrationNumber || 'vehicle'}`, actor: actor.name } },
    },
  );
  await PickerNotification.create({
    userId: batch.pickerId,
    type: 'bulk.batch_dispatched',
    title: `${batchId} is on the road`,
    body: `${batch.stops.length} stops · ${batch.vehicleRegistrationNumber || 'your vehicle'}`,
    data: { batchId },
  });
  await audit('bulk-dispatch', actor, 'load_plan_dispatch', 'BulkBatch', batchId, {
    changes: { status: { from: 'ready', to: 'dispatched' } },
    orders: batch.stops.map((s) => s.orderNumber),
  });
  return toBatchRow(saved as unknown as IPickerBulkBatch);
}

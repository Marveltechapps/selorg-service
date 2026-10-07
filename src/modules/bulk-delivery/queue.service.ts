import mongoose from 'mongoose';
import { Order, type IOrder } from '../orders/order.model';
import { DarkStore } from '../store/dark-store.model';
import { AppError } from '../../utils/AppError';
import {
  B2B_FILTER,
  CLOSED_ORDER,
  LAST_BATCHABLE_STAGE,
  LOADABLE_STAGE,
  STAGE_LABELS,
  assertScope,
  audit,
  bagsFor,
  clientOf,
  escapeRx,
  istDay,
  notOnBatch,
  stageOf,
  storeObjectIds,
  unitsOf,
  type Actor,
  type StoreScope,
} from './ops.shared';
import { HOLD_REASONS, type HoldOrderInput } from './ops.validation';
import type { z } from 'zod';
import type { queueQuerySchema } from './ops.validation';

const HOLD_LABEL: Record<(typeof HOLD_REASONS)[number], string> = {
  credit_check: 'Credit check',
  po_mismatch: 'PO mismatch',
  client_request: 'Client request',
  address_issue: 'Address issue',
  stock_issue: 'Stock issue',
  other: 'Other',
};

/** Orders that may still be batched: open, not dispatched, not already on a batch. */
export function queueBase(scope: StoreScope): Record<string, unknown> {
  const ids = storeObjectIds(scope);
  return {
    ...B2B_FILTER,
    status: { $nin: CLOSED_ORDER },
    'adminFulfillment.stage': { $lte: LAST_BATCHABLE_STAGE },
    $and: [notOnBatch, ...(ids ? [{ storeId: { $in: ids } }] : [])],
  };
}

function priority(day: string | null): 'High' | 'Normal' | 'Low' {
  const today = istDay(new Date())!;
  const tomorrow = istDay(new Date(Date.now() + 86_400_000))!;
  if (!day || day <= today) return 'High';
  return day === tomorrow ? 'Normal' : 'Low';
}

export function toQueueRow(o: IOrder & { updatedAt?: Date }, stores: Map<string, { code: string; name: string }>) {
  const units = unitsOf(o);
  const stage = stageOf(o);
  const store = o.storeId ? stores.get(String(o.storeId)) : undefined;
  const day = istDay(o.estimatedDelivery);
  const hold = o.bulkHold;
  return {
    orderNumber: o.orderNumber,
    client: clientOf(o),
    address: o.adminFulfillment?.addressText || '',
    store: o.storeId ? { id: String(o.storeId), code: store?.code ?? '', name: store?.name ?? '' } : null,
    lines: o.items.length,
    units,
    bags: bagsFor(units),
    value: o.totalBill,
    deliveryDate: day,
    slot: o.adminFulfillment?.slot || o.deliverySlotLabel || '',
    priority: priority(day),
    stage,
    stageLabel: STAGE_LABELS[stage] ?? 'Order Created',
    packed: stage >= LOADABLE_STAGE,
    hold: hold ? { reason: hold.reason, label: HOLD_LABEL[hold.reason as keyof typeof HOLD_LABEL] ?? hold.reason, note: hold.note, by: hold.by, at: hold.at } : null,
    updatedAt: new Date(o.updatedAt ?? Date.now()).toISOString(),
  };
}

export async function storeMap(ids: unknown[]) {
  const valid = [...new Set(ids.map(String).filter((v) => mongoose.isValidObjectId(v)))];
  if (!valid.length) return new Map<string, { code: string; name: string }>();
  const rows = await DarkStore.find({ _id: { $in: valid } }).select('code name').lean();
  return new Map(rows.map((s) => [String(s._id), { code: s.code, name: s.name }]));
}

export async function listQueue(query: z.infer<typeof queueQuerySchema>, scope: StoreScope) {
  const base = queueBase(scope);
  if (query.storeId) {
    if (!mongoose.isValidObjectId(query.storeId)) throw AppError.badRequest('Unknown store');
    assertScope(scope, query.storeId);
    (base.$and as unknown[]).push({ storeId: new mongoose.Types.ObjectId(query.storeId) });
  }
  const notHeld = { bulkHold: null };
  const tabs: Record<string, Record<string, unknown>> = {
    queued: notHeld,
    ready: { ...notHeld, 'adminFulfillment.stage': { $gte: LOADABLE_STAGE, $lte: LAST_BATCHABLE_STAGE } },
    held: { bulkHold: { $ne: null } },
  };
  const filter: Record<string, unknown> = { ...base, ...tabs[query.tab] };
  if (query.q) {
    const rx = escapeRx(query.q);
    (filter.$and as unknown[]) = [...(base.$and as unknown[]), { $or: [{ orderNumber: rx }, { 'adminFulfillment.displayName': rx }, { customerName: rx }] }];
  }

  const ids = storeObjectIds(scope);
  const batchedFilter = {
    ...B2B_FILTER,
    status: { $nin: CLOSED_ORDER },
    bulkBatchId: { $nin: [null, ''] },
    ...(ids ? { storeId: { $in: ids } } : {}),
  };
  const [docs, total, queued, ready, held, batched, value] = await Promise.all([
    Order.find(filter).sort({ estimatedDelivery: 1, createdAt: 1 }).skip((query.page - 1) * query.limit).limit(query.limit),
    Order.countDocuments(filter),
    Order.countDocuments({ ...base, ...tabs.queued }),
    Order.countDocuments({ ...base, ...tabs.ready }),
    Order.countDocuments({ ...base, ...tabs.held }),
    Order.countDocuments(batchedFilter),
    Order.aggregate<{ v: number }>([{ $match: { ...base, ...tabs.queued } }, { $group: { _id: null, v: { $sum: '$totalBill' } } }]),
  ]);
  const stores = await storeMap(docs.map((d) => d.storeId));
  return {
    rows: docs.map((d) => toQueueRow(d, stores)),
    total,
    page: query.page,
    limit: query.limit,
    kpis: { queued, ready, held, batched, value: value[0]?.v ?? 0 },
  };
}

async function loadQueueOrder(orderNumber: string, scope: StoreScope) {
  const order = await Order.findOne({ ...B2B_FILTER, orderNumber });
  if (!order) throw AppError.notFound('Bulk order', orderNumber);
  assertScope(scope, order.storeId ? String(order.storeId) : null);
  return order;
}

export async function holdOrder(orderNumber: string, input: HoldOrderInput, scope: StoreScope, actor: Actor) {
  const order = await loadQueueOrder(orderNumber, scope);
  if (CLOSED_ORDER.includes(order.status)) throw AppError.conflict(`${orderNumber} is ${order.status}`, 'RECORD_CLOSED');
  if (order.bulkHold) throw AppError.conflict(`${orderNumber} is already on hold`, 'ALREADY_HELD');
  if (order.bulkBatchId) throw AppError.conflict(`${orderNumber} is on batch ${order.bulkBatchId}. Remove it from the batch first.`, 'ON_BATCH');
  if (stageOf(order) > LAST_BATCHABLE_STAGE) throw AppError.conflict(`${orderNumber} has left the store`, 'ORDER_DISPATCHED');

  const hold = { reason: input.reason, note: input.note, by: actor.name, at: new Date() };
  const saved = await Order.findOneAndUpdate(
    { _id: order._id, bulkHold: null, status: { $nin: CLOSED_ORDER }, ...notOnBatch },
    {
      $set: { bulkHold: hold },
      $push: { timeline: { status: order.status, timestamp: hold.at, note: `On hold · ${HOLD_LABEL[input.reason]} · ${input.note}`, actor: actor.name } },
    },
    { new: true },
  );
  if (!saved) throw AppError.conflict(`${orderNumber} changed meanwhile. Reload and try again.`, 'STALE_RECORD');
  await audit('bd-queue', actor, 'bulk_order_hold', 'BulkOrder', orderNumber, {
    reason: input.reason,
    note: input.note,
    changes: { hold: { from: null, to: HOLD_LABEL[input.reason] } },
  }, 'warning');
  return toQueueRow(saved, await storeMap([saved.storeId]));
}

export async function releaseHold(orderNumber: string, note: string | undefined, scope: StoreScope, actor: Actor) {
  const order = await loadQueueOrder(orderNumber, scope);
  if (!order.bulkHold) throw AppError.conflict(`${orderNumber} is not on hold`, 'NOT_HELD');
  const previous = order.bulkHold;
  const saved = await Order.findOneAndUpdate(
    { _id: order._id, 'bulkHold.at': previous.at },
    {
      $set: { bulkHold: null },
      $push: { timeline: { status: order.status, timestamp: new Date(), note: `Hold released${note ? ` · ${note}` : ''}`, actor: actor.name } },
    },
    { new: true },
  );
  if (!saved) throw AppError.conflict(`${orderNumber} changed meanwhile. Reload and try again.`, 'STALE_RECORD');
  await audit('bd-queue', actor, 'bulk_order_release', 'BulkOrder', orderNumber, {
    note: note ?? null,
    changes: { hold: { from: HOLD_LABEL[previous.reason as keyof typeof HOLD_LABEL] ?? previous.reason, to: null } },
  });
  return toQueueRow(saved, await storeMap([saved.storeId]));
}

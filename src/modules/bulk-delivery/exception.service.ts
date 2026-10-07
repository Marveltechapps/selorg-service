import type { z } from 'zod';
import { Order } from '../orders/order.model';
import { Notification } from '../notifications/notifications.model';
import { CATEGORIES } from '../notifications/notifications.constants';
import { orderRealtime } from '../../realtime/orderRealtime';
import type { IBulkBatchStop, IPickerBulkBatch } from '../picker/picker.rider.models';
import { AppError } from '../../utils/AppError';
import { logger } from '../../utils/logger';
import { BulkDeliveryException, type IBulkDeliveryException, type ExceptionType, type ResolutionCode } from './exception.model';
import { assertScope, audit, escapeRx, isDuplicateKey, nextSequence, todayStartIst, type Actor, type StoreScope } from './ops.shared';
import type { RescheduleInput, ResolveExceptionInput, exceptionQuerySchema } from './ops.validation';

export const EXCEPTION_LABEL: Record<ExceptionType, string> = {
  unreachable: 'Customer not reachable',
  refused: 'Refused delivery',
  address: 'Wrong or incomplete address',
  other: 'Other',
};

export const RESOLUTION_LABEL: Record<ResolutionCode, string> = {
  resolved_with_customer: 'Resolved with customer',
  redelivered: 'Redelivered',
  returned_to_store: 'Returned to store',
  written_off: 'Written off',
  other: 'Other',
};

const ageMinutes = (from: Date) => Math.max(0, Math.round((Date.now() - new Date(from).getTime()) / 60_000));

export function toExceptionRow(e: IBulkDeliveryException) {
  return {
    exceptionId: e.exceptionId,
    batchId: e.batchId,
    stopId: e.stopId,
    orderNumber: e.orderNumber,
    client: e.client,
    driver: e.driverName ?? '',
    storeCode: e.storeCode ?? '',
    type: e.type,
    typeLabel: EXCEPTION_LABEL[e.type] ?? e.type,
    note: e.note,
    status: e.status,
    reportedAt: e.reportedAt,
    reportedBy: e.reportedBy,
    ageMinutes: e.status === 'open' ? ageMinutes(e.reportedAt) : null,
    resolution: e.resolution
      ? { code: e.resolution.code, label: RESOLUTION_LABEL[e.resolution.code] ?? e.resolution.code, note: e.resolution.note, at: e.resolution.at, by: e.resolution.by }
      : null,
    reschedule: e.reschedule
      ? { deliveryDate: e.reschedule.deliveryDate, slot: e.reschedule.slot, note: e.reschedule.note, at: e.reschedule.at, by: e.reschedule.by }
      : null,
    updatedAt: e.updatedAt,
  };
}

/** One exception per failed stop; called by both the driver app and the admin console. */
export async function openStopException(batch: IPickerBulkBatch, stop: IBulkBatchStop, reportedBy: string) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const exceptionId = await nextSequence(BulkDeliveryException, 'exceptionId', 'EXC', 1000);
      return await BulkDeliveryException.findOneAndUpdate(
        { batchId: batch.batchId, stopId: stop.stopId },
        {
          $setOnInsert: {
            exceptionId,
            orderId: stop.orderId,
            orderNumber: stop.orderNumber,
            client: stop.customerName,
            driverId: String(batch.pickerId),
            driverName: batch.operatorName ?? '',
            storeId: batch.storeId ?? null,
            storeCode: batch.storeCode ?? batch.hubKey ?? '',
            type: (stop.failureReason as ExceptionType) || 'other',
            note: stop.failureNote ?? '',
            status: 'open',
            reportedAt: stop.failedAt ?? new Date(),
            reportedBy,
          },
        },
        { upsert: true, new: true },
      );
    } catch (err) {
      if (!isDuplicateKey(err) || attempt === 2) throw err;
    }
  }
  return null;
}

function scopeFilter(scope: StoreScope) {
  return scope === null ? {} : { $or: [{ storeId: { $in: scope } }, { storeCode: { $in: scope } }] };
}

export async function listExceptions(query: z.infer<typeof exceptionQuerySchema>, scope: StoreScope) {
  const base = scopeFilter(scope);
  const tabs: Record<string, Record<string, unknown>> = {
    open: { status: 'open' },
    closed: { status: { $in: ['resolved', 'rescheduled'] } },
  };
  const filter: Record<string, unknown> = { ...base, ...tabs[query.tab] };
  if (query.q) {
    const rx = escapeRx(query.q);
    filter.$and = [{ $or: [{ exceptionId: rx }, { orderNumber: rx }, { client: rx }, { batchId: rx }, { driverName: rx }] }];
  }
  const today = todayStartIst();
  const [docs, total, open, resolvedToday, rescheduledToday, oldestOpen] = await Promise.all([
    BulkDeliveryException.find(filter).sort({ reportedAt: query.tab === 'open' ? 1 : -1 }).skip((query.page - 1) * query.limit).limit(query.limit),
    BulkDeliveryException.countDocuments(filter),
    BulkDeliveryException.countDocuments({ ...base, ...tabs.open }),
    BulkDeliveryException.countDocuments({ ...base, status: 'resolved', 'resolution.at': { $gte: today } }),
    BulkDeliveryException.countDocuments({ ...base, status: 'rescheduled', 'reschedule.at': { $gte: today } }),
    BulkDeliveryException.findOne({ ...base, ...tabs.open }).sort({ reportedAt: 1 }).select('reportedAt').lean(),
  ]);
  return {
    rows: docs.map(toExceptionRow),
    total,
    page: query.page,
    limit: query.limit,
    kpis: { open, resolvedToday, rescheduledToday, oldestOpenMinutes: oldestOpen ? ageMinutes(oldestOpen.reportedAt) : null },
  };
}

async function loadOpen(exceptionId: string, scope: StoreScope) {
  const exc = await BulkDeliveryException.findOne({ exceptionId });
  if (!exc) throw AppError.notFound('Exception', exceptionId);
  assertScope(scope, exc.storeId, exc.storeCode);
  if (exc.status !== 'open') throw AppError.conflict(`${exceptionId} is already ${exc.status}`, 'EXCEPTION_CLOSED');
  return exc;
}

export async function resolveException(exceptionId: string, input: ResolveExceptionInput, scope: StoreScope, actor: Actor) {
  const exc = await loadOpen(exceptionId, scope);
  const resolution = { code: input.resolution, note: input.note, at: new Date(), by: actor.name };
  const saved = await BulkDeliveryException.findOneAndUpdate({ _id: exc._id, status: 'open' }, { $set: { status: 'resolved', resolution } }, { new: true });
  if (!saved) throw AppError.conflict(`${exceptionId} was just closed by someone else`, 'EXCEPTION_CLOSED');
  await Order.updateOne(
    { _id: exc.orderId },
    { $push: { timeline: { status: 'delivery_failed', timestamp: resolution.at, note: `Exception ${exceptionId} resolved · ${RESOLUTION_LABEL[input.resolution]} · ${input.note}`, actor: actor.name } } },
  );
  await audit('bd-exceptions', actor, 'bulk_exception_resolve', 'BulkDeliveryException', exceptionId, {
    orderNumber: exc.orderNumber,
    changes: { status: { from: 'open', to: 'resolved' }, resolution: { from: null, to: input.resolution } },
    note: input.note,
  });
  return toExceptionRow(saved);
}

async function notifyCustomer(userId: unknown, title: string, body: string, data: Record<string, unknown>, dedupeKey: string) {
  try {
    const doc = await Notification.create({ userId, title, body, category: CATEGORIES.ORDER, data, dedupeKey });
    orderRealtime.publishInboxNotification(String(doc.userId), { _id: doc._id, title: doc.title, body: doc.body, read: false, data, createdAt: doc.createdAt });
    return true;
  } catch (err) {
    if (isDuplicateKey(err)) return true;
    logger.warn('[bulk-delivery] customer notification failed', { error: (err as Error).message, dedupeKey });
    return false;
  }
}

/** Puts the order back in the queue for a new day/slot and tells the customer. */
export async function rescheduleException(exceptionId: string, input: RescheduleInput, scope: StoreScope, actor: Actor) {
  const exc = await loadOpen(exceptionId, scope);
  const order = await Order.findById(exc.orderId);
  if (!order) throw AppError.notFound('Order', exc.orderNumber);
  if (['cancelled', 'delivered'].includes(order.status)) throw AppError.conflict(`${exc.orderNumber} is ${order.status}`, 'RECORD_CLOSED');
  if (order.bulkBatchId && order.bulkBatchId !== exc.batchId) {
    throw AppError.conflict(`${exc.orderNumber} is already on batch ${order.bulkBatchId}`, 'ON_BATCH');
  }

  const at = new Date();
  const reschedule = { deliveryDate: input.deliveryDate, slot: input.slot, note: input.note ?? '', at, by: actor.name };
  const saved = await BulkDeliveryException.findOneAndUpdate({ _id: exc._id, status: 'open' }, { $set: { status: 'rescheduled', reschedule } }, { new: true });
  if (!saved) throw AppError.conflict(`${exceptionId} was just closed by someone else`, 'EXCEPTION_CLOSED');

  const previous = { deliveryDate: order.estimatedDelivery ?? null, slot: order.adminFulfillment?.slot || order.deliverySlotLabel || '' };
  await Order.updateOne(
    { _id: order._id },
    {
      $set: {
        status: 'getting-packed',
        estimatedDelivery: new Date(`${input.deliveryDate}T08:00:00+05:30`),
        deliverySlotLabel: input.slot,
        'adminFulfillment.slot': input.slot,
        'adminFulfillment.stage': 5,
        'adminFulfillment.riderName': '',
        bulkBatchId: null,
        riderId: null,
        pickerId: null,
        riderStage: null,
      },
      $push: { timeline: { status: 'getting-packed', timestamp: at, note: `Rescheduled to ${input.deliveryDate} ${input.slot} (${exceptionId})${input.note ? ` · ${input.note}` : ''}`, actor: actor.name } },
    },
  );

  const dayLabel = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' }).format(new Date(`${input.deliveryDate}T12:00:00+05:30`));
  const notified = await notifyCustomer(
    order.userId,
    `Order ${order.orderNumber} rescheduled`,
    `We couldn't complete your delivery. It's now planned for ${dayLabel}, ${input.slot}.`,
    { orderId: String(order._id), orderNumber: order.orderNumber, deliveryDate: input.deliveryDate, slot: input.slot },
    `bulk-reschedule:${exceptionId}`,
  );

  await audit('bd-exceptions', actor, 'bulk_exception_reschedule', 'BulkDeliveryException', exceptionId, {
    orderNumber: exc.orderNumber,
    changes: {
      status: { from: 'open', to: 'rescheduled' },
      deliveryDate: { from: previous.deliveryDate, to: input.deliveryDate },
      slot: { from: previous.slot, to: input.slot },
    },
    customerNotified: notified,
  });
  return { ...toExceptionRow(saved), customerNotified: notified };
}

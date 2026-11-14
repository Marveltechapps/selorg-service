import type { PipelineStage } from 'mongoose';
import type { z } from 'zod';
import { Order } from '../orders/order.model';
import { notifyCustomerOrderLifecycle } from '../orders/fulfillment.service';
import { PickerUser } from '../picker/picker.models';
import { PickerBulkBatch, type IBulkBatchStop, type IPickerBulkBatch } from '../picker/picker.rider.models';
import { maybeCompleteBatch } from '../picker/picker.bulk.service';
import { recordCodCollection } from '../picker/picker.cash.service';
import { creditEarnings } from '../picker/picker.service';
import { AppError } from '../../utils/AppError';
import { logger } from '../../utils/logger';
import { loadBatch } from './batch.service';
import { EXCEPTION_LABEL, openStopException } from './exception.service';
import { PLANNING_STATUSES, RUN_STATUSES, audit, bagsFor, escapeRx, istTime, todayStartIst, type Actor, type StoreScope } from './ops.shared';
import type { DeliverStopInput, FailStopInput, stopQuerySchema } from './ops.validation';

type StopRow = IBulkBatchStop & { batchId: string; batchStatus: string; operatorName?: string; vehicle?: string; storeCode?: string };

function toStopRow(r: StopRow) {
  return {
    batchId: r.batchId,
    batchStatus: r.batchStatus,
    stopId: r.stopId,
    seq: r.seq + 1,
    orderNumber: r.orderNumber,
    client: r.customerName,
    address: r.address,
    phone: r.phone ?? '',
    operator: r.operatorName ?? '',
    vehicle: r.vehicle ?? '',
    storeCode: r.storeCode ?? '',
    bags: r.bags ?? bagsFor(r.itemCount),
    units: r.itemCount,
    eta: r.etaMinutes ?? null,
    status: r.status,
    paymentMode: r.paymentMode,
    codAmount: r.codAmount ?? null,
    codCollected: r.codCollected ?? null,
    deliveredAt: r.deliveredAt ?? null,
    deliveredTime: istTime(r.deliveredAt),
    failedAt: r.failedAt ?? null,
    failedTime: istTime(r.failedAt),
    failureReason: r.failureReason ?? null,
    failureLabel: r.failureReason ? EXCEPTION_LABEL[r.failureReason as keyof typeof EXCEPTION_LABEL] ?? r.failureReason : null,
    failureNote: r.failureNote ?? '',
    deliveryNote: r.deliveryNote ?? '',
    canAct: r.status === 'pending' && RUN_STATUSES.includes(r.batchStatus),
  };
}

export async function listStops(query: z.infer<typeof stopQuerySchema>, scope: StoreScope) {
  const batchMatch: Record<string, unknown> = scope === null ? {} : { storeId: { $in: scope } };
  if (query.batchId) batchMatch.batchId = query.batchId;
  const today = todayStartIst();
  const openRuns = ['ready', ...PLANNING_STATUSES, ...RUN_STATUSES];
  const tabMatch: Record<string, Record<string, unknown>> = {
    pending: { 'stops.status': 'pending', status: { $in: openRuns } },
    delivered: { 'stops.status': 'delivered' },
    failed: { 'stops.status': 'failed' },
  };
  const textMatch = query.q
    ? { $or: [{ 'stops.orderNumber': escapeRx(query.q) }, { 'stops.customerName': escapeRx(query.q) }, { batchId: escapeRx(query.q) }] }
    : {};
  const sortKey: Record<string, 1 | -1> =
    query.tab === 'delivered' ? { 'stops.deliveredAt': -1 } : query.tab === 'failed' ? { 'stops.failedAt': -1 } : { assignedAt: 1, 'stops.seq': 1 };

  const pipeline: PipelineStage[] = [
    { $match: batchMatch },
    { $unwind: '$stops' },
    { $match: { ...tabMatch[query.tab], ...textMatch } },
    {
      $facet: {
        rows: [
          { $sort: sortKey },
          { $skip: (query.page - 1) * query.limit },
          { $limit: query.limit },
          {
            $replaceRoot: {
              newRoot: {
                $mergeObjects: ['$stops', { batchId: '$batchId', batchStatus: '$status', operatorName: '$operatorName', vehicle: '$vehicleRegistrationNumber', storeCode: '$storeCode' }],
              },
            },
          },
        ],
        total: [{ $count: 'n' }],
      },
    },
  ];
  const kpiPipeline: PipelineStage[] = [
    { $match: batchMatch },
    { $unwind: '$stops' },
    {
      $group: {
        _id: null,
        pending: { $sum: { $cond: [{ $and: [{ $eq: ['$stops.status', 'pending'] }, { $in: ['$status', openRuns] }] }, 1, 0] } },
        deliveredToday: { $sum: { $cond: [{ $and: [{ $eq: ['$stops.status', 'delivered'] }, { $gte: ['$stops.deliveredAt', today] }] }, 1, 0] } },
        failedToday: { $sum: { $cond: [{ $and: [{ $eq: ['$stops.status', 'failed'] }, { $gte: ['$stops.failedAt', today] }] }, 1, 0] } },
      },
    },
  ];
  const [[page], [kpis], runs] = await Promise.all([
    PickerBulkBatch.aggregate<{ rows: StopRow[]; total: { n: number }[] }>(pipeline),
    PickerBulkBatch.aggregate<{ pending: number; deliveredToday: number; failedToday: number }>(kpiPipeline),
    PickerBulkBatch.find({ ...batchMatch, status: { $in: openRuns } }).select('batchId status operatorName vehicleRegistrationNumber').sort({ assignedAt: 1 }).lean(),
  ]);
  return {
    rows: (page?.rows ?? []).map(toStopRow),
    total: page?.total[0]?.n ?? 0,
    page: query.page,
    limit: query.limit,
    kpis: { pending: kpis?.pending ?? 0, deliveredToday: kpis?.deliveredToday ?? 0, failedToday: kpis?.failedToday ?? 0 },
    runs: runs.map((b) => ({ batchId: b.batchId, status: b.status, operator: b.operatorName ?? '', vehicle: b.vehicleRegistrationNumber ?? '' })),
  };
}

async function loadRunStop(batchId: string, stopId: string, scope: StoreScope) {
  const batch = await loadBatch(batchId, scope);
  const stop = batch.stops.find((s) => s.stopId === stopId);
  if (!stop) throw AppError.notFound('Stop', `${batchId}/${stopId}`);
  if (stop.status !== 'pending') throw AppError.conflict(`${stop.orderNumber} is already ${stop.status}`, 'STOP_ALREADY_RESOLVED');
  if (!RUN_STATUSES.includes(batch.status)) {
    throw AppError.conflict(batch.status === 'ready' ? `${batchId} hasn't left the store yet` : `${batchId} is ${batch.status}`, 'BATCH_NOT_RUNNING');
  }
  return { batch, stop };
}

async function refreshAndComplete(batchObjectId: unknown) {
  const fresh = (await PickerBulkBatch.findById(batchObjectId)) as IPickerBulkBatch | null;
  if (!fresh) return { completed: false, status: 'unknown' };
  const result = await maybeCompleteBatch(fresh);
  return { completed: result.completed, status: fresh.status };
}

function stopKpis(batch: IPickerBulkBatch) {
  return {
    pending: batch.stops.filter((s) => s.status === 'pending').length,
    delivered: batch.stops.filter((s) => s.status === 'delivered').length,
    failed: batch.stops.filter((s) => s.status === 'failed').length,
  };
}

export async function markStopDelivered(batchId: string, stopId: string, input: DeliverStopInput, scope: StoreScope, actor: Actor) {
  const { batch, stop } = await loadRunStop(batchId, stopId, scope);
  const order = await Order.findById(stop.orderId);
  if (!order) throw AppError.notFound('Order', stop.orderNumber);
  if (order.status === 'cancelled') throw AppError.conflict(`${stop.orderNumber} is cancelled`, 'RECORD_CLOSED');

  const expectedCod = stop.codAmount ?? null;
  if (expectedCod != null && expectedCod > 0) {
    if (input.codCollected == null) {
      throw AppError.badRequest(`Record the ₹${expectedCod} collected for this COD order`, [{ field: 'codCollected', message: 'Required for COD' }]);
    }
    if (Math.round(input.codCollected) !== expectedCod) {
      throw new AppError(`Collected amount must be ₹${expectedCod}`, 409, 'COD_AMOUNT_MISMATCH', [{ field: 'codCollected', message: `Expected ${expectedCod}` }]);
    }
  }

  const deliveredAt = new Date();
  const res = await PickerBulkBatch.updateOne(
    { _id: batch._id, status: { $in: RUN_STATUSES }, stops: { $elemMatch: { stopId, status: 'pending' } } },
    {
      $set: {
        'stops.$.status': 'delivered',
        'stops.$.phase': 'arrived',
        'stops.$.deliveredAt': deliveredAt,
        'stops.$.deliveryNote': input.note ?? '',
        ...(expectedCod != null ? { 'stops.$.codCollected': expectedCod } : {}),
      },
    },
  );
  if (res.modifiedCount !== 1) throw AppError.conflict(`${stop.orderNumber} was just updated by the driver. Reload.`, 'STOP_ALREADY_RESOLVED');

  const paid = !(expectedCod != null && expectedCod > 0) && order.paymentStatus !== 'paid' && order.paymentStatus !== 'cod_pending';
  await Order.updateOne(
    { _id: order._id },
    {
      $set: {
        status: 'delivered',
        riderStage: 'delivered',
        deliveredAt,
        'adminFulfillment.stage': 8,
        ...(expectedCod != null && expectedCod > 0 ? { codCollectedAmount: expectedCod, paymentStatus: 'cod_pending' } : {}),
        ...(paid ? { paymentStatus: 'paid' } : {}),
      },
      $push: { timeline: { status: 'delivered', timestamp: deliveredAt, note: `Delivered (${batchId} stop ${stop.seq + 1}) · confirmed by dispatch${input.note ? ` · ${input.note}` : ''}`, actor: actor.name } },
    },
  );

  const pickerId = String(batch.pickerId);
  if (expectedCod != null && expectedCod > 0) {
    await recordCodCollection({ pickerId, amount: expectedCod, orderId: order._id, orderNumber: order.orderNumber, batchId, hubKey: batch.hubKey });
  }
  if (stop.payout) await creditEarnings(pickerId, stop.payout, `Bulk stop ${batchId} · ${stop.bagCode}`, String(order._id), { category: 'delivery' });
  try {
    const { creditTipForDeliveredOrder } = await import('../rider-earnings/tip.service');
    const freshForTip = await Order.findById(order._id);
    if (freshForTip) await creditTipForDeliveredOrder(freshForTip.toObject());
  } catch (err) {
    logger.warn('[bulk-stop] tip credit failed', { orderId: String(order._id), error: (err as Error).message });
  }
  await PickerUser.updateOne({ _id: pickerId }, { $inc: { totalTrips: 1 } });

  const completion = await refreshAndComplete(batch._id);
  const fresh = (await Order.findById(order._id))!;
  await notifyCustomerOrderLifecycle(fresh, 'delivered', { actor: actor.name }).catch(() => undefined);
  await audit('bd-stops', actor, 'bulk_stop_delivered', 'BulkStop', `${batchId}/${stopId}`, {
    orderNumber: stop.orderNumber,
    changes: { status: { from: 'pending', to: 'delivered' } },
    deliveredAt,
    codCollected: expectedCod,
    batchCompleted: completion.completed,
  });
  const after = (await PickerBulkBatch.findById(batch._id).lean()) as unknown as IPickerBulkBatch;
  return { stopId, orderNumber: stop.orderNumber, status: 'delivered' as const, deliveredAt, batch: { batchId, status: after.status, ...stopKpis(after) } };
}

export async function markStopFailed(batchId: string, stopId: string, input: FailStopInput, scope: StoreScope, actor: Actor) {
  const { batch, stop } = await loadRunStop(batchId, stopId, scope);
  const failedAt = new Date();
  const res = await PickerBulkBatch.updateOne(
    { _id: batch._id, status: { $in: RUN_STATUSES }, stops: { $elemMatch: { stopId, status: 'pending' } } },
    {
      $set: {
        'stops.$.status': 'failed',
        'stops.$.failedAt': failedAt,
        'stops.$.failureReason': input.reason,
        'stops.$.failureNote': input.note,
        'stops.$.returnToHub': true,
      },
    },
  );
  if (res.modifiedCount !== 1) throw AppError.conflict(`${stop.orderNumber} was just updated by the driver. Reload.`, 'STOP_ALREADY_RESOLVED');

  await Order.updateOne(
    { _id: stop.orderId },
    {
      $set: { riderStage: 'cancelled', deliveryFailedAt: failedAt, riderCancellationReason: input.reason, riderCancellationNote: input.note },
      $inc: { riderReassignmentCount: 1 },
      $push: { timeline: { status: 'delivery_failed', timestamp: failedAt, note: `Delivery failed · ${EXCEPTION_LABEL[input.reason]} · ${input.note}`, actor: actor.name } },
    },
  );
  const exception = await openStopException(
    batch,
    { ...(stop as unknown as { toObject: () => IBulkBatchStop }).toObject(), failedAt, failureReason: input.reason, failureNote: input.note },
    actor.name,
  );
  const completion = await refreshAndComplete(batch._id);
  await audit('bd-stops', actor, 'bulk_stop_failed', 'BulkStop', `${batchId}/${stopId}`, {
    orderNumber: stop.orderNumber,
    changes: { status: { from: 'pending', to: 'failed' } },
    reason: input.reason,
    note: input.note,
    failedAt,
    exceptionId: exception?.exceptionId ?? null,
    batchCompleted: completion.completed,
  }, 'warning');
  const after = (await PickerBulkBatch.findById(batch._id).lean()) as unknown as IPickerBulkBatch;
  return {
    stopId,
    orderNumber: stop.orderNumber,
    status: 'failed' as const,
    failedAt,
    exceptionId: exception?.exceptionId ?? null,
    batch: { batchId, status: after.status, ...stopKpis(after) },
  };
}

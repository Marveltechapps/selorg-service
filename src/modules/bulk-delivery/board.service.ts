import { Order } from '../orders/order.model';
import { PickerBulkBatch, type IPickerBulkBatch } from '../picker/picker.rider.models';
import { BulkDeliveryException } from './exception.model';
import { toBatchRow } from './batch.service';
import { queueBase, storeMap, toQueueRow } from './queue.service';
import { B2B_FILTER, CLOSED_ORDER, LOADABLE_STAGE, LAST_BATCHABLE_STAGE, PLANNING_STATUSES, RUN_STATUSES, istTime, storeObjectIds, todayStartIst, type StoreScope } from './ops.shared';

const LIVE_STATUSES = [...PLANNING_STATUSES, 'ready', ...RUN_STATUSES];
const PREVIEW = 40;

function batchBase(scope: StoreScope): Record<string, unknown> {
  return { source: 'admin', ...(scope === null ? {} : { storeId: { $in: scope } }) };
}

function toRun(batch: IPickerBulkBatch) {
  const row = toBatchRow(batch);
  return {
    batchId: row.batchId,
    vehicle: row.vehicle.registration || '—',
    orders: row.totals.stops,
    stops: `${row.totals.delivered}/${row.totals.stops}`,
    driver: row.operator.name || 'Unassigned',
    departed: istTime(row.startedAt) || '—',
    eta: row.totals.estimatedMinutes ? `${row.totals.estimatedMinutes} min` : row.route?.plannedStart || '—',
    status: row.status,
    store: row.store.code || row.store.name || '—',
  };
}

/** Live board for Bulk Delivery: batches on the road, the unbatched queue, and today's completions. */
export async function listBoard(scope: StoreScope) {
  const batches = batchBase(scope);
  const queue = queueBase(scope);
  const notHeld = { bulkHold: null };
  const ids = storeObjectIds(scope);
  const exceptionBase = scope === null ? {} : { $or: [{ storeId: { $in: scope } }, { storeCode: { $in: scope } }] };
  const today = todayStartIst();
  const batchedFilter = {
    ...B2B_FILTER,
    status: { $nin: CLOSED_ORDER },
    bulkBatchId: { $nin: [null, ''] },
    ...(ids ? { storeId: { $in: ids } } : {}),
  };

  const [activeDocs, completedDocs, queueDocs, activeBatches, outDocs, queued, ready, held, batched, openExceptions, completedToday] =
    await Promise.all([
      PickerBulkBatch.find({ ...batches, status: { $in: LIVE_STATUSES } }).sort({ assignedAt: -1 }).limit(PREVIEW),
      PickerBulkBatch.find({ ...batches, status: 'completed', completedAt: { $gte: today } }).sort({ completedAt: -1 }).limit(PREVIEW),
      Order.find({ ...queue, ...notHeld }).sort({ estimatedDelivery: 1, createdAt: 1 }).limit(PREVIEW),
      PickerBulkBatch.countDocuments({ ...batches, status: { $in: LIVE_STATUSES } }),
      PickerBulkBatch.find({ ...batches, status: { $in: RUN_STATUSES } }).select('vehicleRegistrationNumber').lean(),
      Order.countDocuments({ ...queue, ...notHeld }),
      Order.countDocuments({ ...queue, ...notHeld, 'adminFulfillment.stage': { $gte: LOADABLE_STAGE, $lte: LAST_BATCHABLE_STAGE } }),
      Order.countDocuments({ ...queue, bulkHold: { $ne: null } }),
      Order.countDocuments(batchedFilter),
      BulkDeliveryException.countDocuments({ ...exceptionBase, status: 'open' }),
      PickerBulkBatch.countDocuments({ ...batches, status: 'completed', completedAt: { $gte: today } }),
    ]);

  const stores = await storeMap(queueDocs.map((o) => o.storeId));
  const vehicles = new Set(outDocs.map((b) => b.vehicleRegistrationNumber).filter((v): v is string => Boolean(v)));

  return {
    asOf: new Date().toISOString(),
    kpis: {
      activeBatches,
      queued,
      ready,
      held,
      batched,
      outForDelivery: outDocs.length,
      vehiclesEnRoute: vehicles.size,
      exceptions: openExceptions,
      completedToday,
    },
    active: activeDocs.map((b) => toRun(b)),
    queue: queueDocs.map((o) => toQueueRow(o, stores)),
    completed: completedDocs.map((b) => toRun(b)),
  };
}

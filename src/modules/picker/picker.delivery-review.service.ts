import type { Request } from 'express';
import mongoose from 'mongoose';
import { Order } from '../orders/order.model';
import { orderFilter } from '../orders/order.repository';
import { PickerUser } from './picker.models';
import { PickerBulkBatch } from './picker.rider.models';
import { clawBackEarnings, creditEarnings, releaseHeldEarnings } from './picker.service';
import { formatAddressLine } from './picker.format';
import { assertDarkStoreAccess, darkStoreCandidates } from '../admin/staff-scope';
import { AdminOpsNotification } from '../admin-inbox/admin-inbox.model';
import { AppError } from '../../utils/AppError';
import { logger } from '../../utils/logger';

export type DeliveryReviewDecision = 'approve' | 'reject';

export interface DeliveryReviewItem {
  id: string;
  orderNumber: string;
  riderId: string;
  riderName: string;
  hubKey: string;
  storeId: string;
  deliveredAt: string | null;
  reason: string;
  payout: number;
  address: string;
}

async function payoutByOrderId(rows: Array<{ _id: unknown; riderPayout?: number; deliveryType?: string }>): Promise<Map<string, number>> {
  const amounts = new Map<string, number>();
  for (const row of rows) amounts.set(String(row._id), Math.round(row.riderPayout || 0));
  const bulkIds = rows.filter((row) => row.deliveryType === 'bulk').map((row) => row._id);
  if (!bulkIds.length) return amounts;
  const batches = await PickerBulkBatch.find({ 'stops.orderId': { $in: bulkIds } })
    .select('stops.orderId stops.payout')
    .lean();
  for (const batch of batches) {
    for (const stop of batch.stops || []) {
      if (stop.payout) amounts.set(String(stop.orderId), Math.round(stop.payout));
    }
  }
  return amounts;
}

export async function listDeliveryReviews(req: Request): Promise<DeliveryReviewItem[]> {
  const filter: Record<string, unknown> = { 'deliveryProof.status': 'pending_review' };
  const candidates = await darkStoreCandidates(req);
  if (candidates !== null) {
    const ids = candidates
      .filter((id) => mongoose.Types.ObjectId.isValid(id))
      .map((id) => new mongoose.Types.ObjectId(id));
    filter.$or = [{ storeId: { $in: ids } }, { offerHubKey: { $in: candidates } }];
  }
  const rows = await Order.find(filter)
    .sort({ deliveredAt: -1 })
    .limit(100)
    .select('orderNumber pickerId riderPayout offerHubKey storeId deliveredAt deliveryProof deliveryAddress deliveryType')
    .lean();
  const payouts = await payoutByOrderId(rows);
  const riderIds = [...new Set(rows.map((row) => String(row.pickerId || '')).filter((id) => mongoose.isValidObjectId(id)))];
  const riders = riderIds.length
    ? await PickerUser.find({ _id: { $in: riderIds } }).select('name').lean() as Array<{ _id: unknown; name?: string }>
    : [];
  const names = new Map(riders.map((rider) => [String(rider._id), rider.name || 'Rider']));
  return rows.map((row) => ({
    id: String(row._id),
    orderNumber: row.orderNumber || String(row._id),
    riderId: String(row.pickerId || ''),
    riderName: names.get(String(row.pickerId || '')) || 'Rider',
    hubKey: row.offerHubKey || '',
    storeId: row.storeId ? String(row.storeId) : '',
    deliveredAt: row.deliveredAt ? new Date(row.deliveredAt).toISOString() : null,
    reason: row.deliveryProof?.reason || 'Delivery needs a supervisor check',
    payout: payouts.get(String(row._id)) || 0,
    address: formatAddressLine(row.deliveryAddress),
  }));
}

async function settlePayout(
  order: { _id: unknown; orderNumber?: string; pickerId?: unknown; riderPayout?: number; deliveryType?: string; bulkBatchId?: string | null },
  decision: DeliveryReviewDecision,
): Promise<void> {
  const pickerId = String(order.pickerId || '');
  if (!mongoose.isValidObjectId(pickerId)) return;
  const referenceId = String(order._id);
  const label = order.orderNumber || referenceId;
  if (decision === 'reject') {
    await clawBackEarnings(pickerId, referenceId, `Delivery ${label} proof rejected`);
    const { reverseDeliveryTip } = await import('../rider-earnings/tip.service');
    await reverseDeliveryTip(order, `Delivery ${label} proof rejected`);
    return;
  }
  const released = await releaseHeldEarnings(pickerId, referenceId);
  if (released === 'none') {
    const payouts = await payoutByOrderId([order]);
    const amount = payouts.get(referenceId) || 0;
    if (amount > 0) {
      await creditEarnings(pickerId, amount, `Delivery ${label} approved`, referenceId, { category: 'delivery' });
    }
  }
  const { releasePendingDeliveryTip } = await import('../rider-earnings/tip.service');
  await releasePendingDeliveryTip(order);
}

export async function decideDeliveryReview(
  req: Request,
  orderId: string,
  decision: DeliveryReviewDecision,
  note?: string,
): Promise<{ id: string; status: 'confirmed' | 'rejected' }> {
  const order = await Order.findOne(orderFilter(orderId));
  if (!order) throw AppError.notFound('Order');
  if (order.deliveryProof?.status !== 'pending_review') {
    throw AppError.conflict('This delivery has already been reviewed.', 'ALREADY_REVIEWED');
  }
  await assertDarkStoreAccess(req, order.storeId, order.offerHubKey);

  const now = new Date();
  const status = decision === 'approve' ? 'confirmed' : 'rejected';
  const actorId = req.user?.userId || '';
  const actorName = req.user?.name || req.user?.email || 'admin';
  const claimed = await Order.findOneAndUpdate(
    { _id: order._id, 'deliveryProof.status': 'pending_review' },
    {
      $set: {
        'deliveryProof.status': status,
        'deliveryProof.reviewedAt': now,
        'deliveryProof.reviewedBy': actorId,
        'deliveryProof.reviewNote': note || '',
      },
    },
    { new: true },
  );
  if (!claimed) throw AppError.conflict('This delivery has already been reviewed.', 'ALREADY_REVIEWED');

  try {
    await settlePayout(claimed, decision);
  } catch (err) {
    await Order.updateOne(
      { _id: order._id },
      {
        $set: {
          'deliveryProof.status': 'pending_review',
          'deliveryProof.reviewedAt': null,
          'deliveryProof.reviewedBy': '',
          'deliveryProof.reviewNote': '',
        },
      },
    );
    throw err;
  }

  const reviewNote = decision === 'approve'
    ? 'Delivery proof approved — payout released'
    : `Delivery proof rejected — payout reversed${note ? `: ${note}` : ''}`;
  await Order.updateOne(
    { _id: order._id },
    { $push: { timeline: { status: 'delivered', timestamp: now, actor: actorName, note: reviewNote } } },
  );
  await PickerBulkBatch.updateMany(
    { 'stops.orderId': order._id },
    { $set: { 'stops.$[stop].proofStatus': status } },
    { arrayFilters: [{ 'stop.orderId': order._id, 'stop.proofStatus': 'pending_review' }] },
  );
  try {
    await AdminOpsNotification.updateMany(
      { eventType: 'DELIVERY_PENDING_REVIEW', entityId: String(order._id), archived: { $ne: true } },
      { $set: { archived: true, archivedAt: now, isRead: true, readAt: now } },
    );
  } catch (err) {
    logger.warn('[delivery-review] inbox archive failed', { orderId: String(order._id), error: (err as Error).message });
  }
  return { id: String(order._id), status };
}

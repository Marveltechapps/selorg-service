/**
 * Absolute-time auto-cancellation from CustomerOrder.createdAt (UTC ms).
 *
 * - 30m: no darkstore engagement AND no rider accept → cancel
 * - 60m: still undelivered → cancel even if assigned
 *
 * Survives restarts via Mongo createdAt + periodic sweep; multi-instance safety
 * via Redis job leader + withJobLock + atomic findOneAndUpdate claims.
 */
import mongoose from 'mongoose';
import { Order, type IOrder } from './order.model';
import { PickerUser } from '../picker/picker.models';
import { AppError } from '../../utils/AppError';
import { logger } from '../../utils/logger';
import { emitOrderStatus } from '../../services/realtime.service';
import { onCustomerOrderCancelled } from './fulfillment.service';
import { settleUndeliveredCancellationRefund } from './cancellation.service';
import {
  AUTO_CANCEL_MAX_LIFETIME,
  AUTO_CANCEL_NO_ENGAGEMENT,
  CANCELLATION_SOURCE_SYSTEM,
  customerFacingAutoCancelNote,
  maxLifetimeCancelMinutes,
  noEngagementCancelMinutes,
  type AutoCancelReasonCode,
} from './order-auto-cancel.constants';

const BATCH_LIMIT = Math.max(10, Number(process.env.ORDER_AUTO_CANCEL_BATCH_LIMIT || 50));

/** Rider has accepted / is actively delivering. */
export function isRiderEngaged(order: {
  pickerId?: unknown;
  riderStage?: string | null;
  acceptedAt?: Date | string | null;
}): boolean {
  if (order.pickerId) return true;
  if (order.acceptedAt) return true;
  const stage = String(order.riderStage || '');
  return ['accepted', 'at_store', 'picked_up', 'delivered'].includes(stage);
}

/**
 * Darkstore picker has claimed / started packing.
 * `getting-packed` and later customer statuses count; preparation past awaiting_picker counts.
 * `riderStage: offered` alone is NOT darkstore engagement (broadcast can precede claim).
 */
export function isDarkstoreEngaged(order: {
  status?: string | null;
  preparationStage?: string | null;
}): boolean {
  const status = String(order.status || '');
  if (['getting-packed', 'on-the-way', 'arrived', 'delivered'].includes(status)) return true;
  const prep = String(order.preparationStage || '').trim();
  if (!prep || prep === 'awaiting_picker') return false;
  return true;
}

export function isOrderEngaged(order: {
  pickerId?: unknown;
  riderStage?: string | null;
  acceptedAt?: Date | string | null;
  status?: string | null;
  preparationStage?: string | null;
}): boolean {
  return isRiderEngaged(order) || isDarkstoreEngaged(order);
}

export function autoCancelDeadlines(
  createdAt: Date | string,
  nowMs: number = Date.now(),
): {
  createdMs: number;
  noEngagementDeadlineMs: number;
  maxLifetimeDeadlineMs: number;
  pastNoEngagement: boolean;
  pastMaxLifetime: boolean;
} {
  const createdMs = new Date(createdAt).getTime();
  const noEngagementDeadlineMs = createdMs + noEngagementCancelMinutes() * 60_000;
  const maxLifetimeDeadlineMs = createdMs + maxLifetimeCancelMinutes() * 60_000;
  return {
    createdMs,
    noEngagementDeadlineMs,
    maxLifetimeDeadlineMs,
    pastNoEngagement: Number.isFinite(createdMs) && nowMs >= noEngagementDeadlineMs,
    pastMaxLifetime: Number.isFinite(createdMs) && nowMs >= maxLifetimeDeadlineMs,
  };
}

/** Throws ORDER_EXPIRED when the absolute 60m lifetime has passed (blocks accept/claim). */
export function assertWithinMaxOrderLifetime(
  order: { createdAt?: Date | string; status?: string | null; orderNumber?: string; isAppReviewDemo?: boolean },
  now: Date = new Date(),
): void {
  if (order.isAppReviewDemo) return;
  if (!order.createdAt) return;
  if (String(order.status || '') === 'delivered' || String(order.status || '') === 'cancelled') return;
  const { pastMaxLifetime } = autoCancelDeadlines(order.createdAt, now.getTime());
  if (pastMaxLifetime) {
    throw new AppError(
      `Order ${order.orderNumber || ''} exceeded the ${maxLifetimeCancelMinutes()}-minute delivery window and can no longer be accepted.`,
      409,
      'ORDER_EXPIRED',
    );
  }
}

/** Live standard orders only — bulk keeps its own exception path. */
function liveStandardBase(now: Date): Record<string, unknown> {
  return {
    deliveryType: { $ne: 'bulk' },
    status: { $nin: ['delivered', 'cancelled'] },
    createdAt: { $lte: now },
    isAppReviewDemo: { $ne: true },
  };
}

/** No picker claim and no rider accept — eligible for the 30m rule. */
export function noEngagementFilter(now: Date): Record<string, unknown> {
  const cutoff = new Date(now.getTime() - noEngagementCancelMinutes() * 60_000);
  return {
    ...liveStandardBase(now),
    createdAt: { $lte: cutoff },
    status: { $in: ['pending', 'confirmed'] },
    pickerId: null,
    acceptedAt: null,
    $and: [
      {
        $or: [
          { riderStage: null },
          { riderStage: { $exists: false } },
          { riderStage: { $in: ['offered', 'cancelled'] } },
        ],
      },
      {
        $or: [
          { preparationStage: null },
          { preparationStage: { $exists: false } },
          { preparationStage: '' },
          { preparationStage: 'awaiting_picker' },
        ],
      },
    ],
  };
}

/** Absolute 60m lifetime — includes assigned / in-flight undelivered orders. */
export function maxLifetimeFilter(now: Date): Record<string, unknown> {
  const cutoff = new Date(now.getTime() - maxLifetimeCancelMinutes() * 60_000);
  return {
    ...liveStandardBase(now),
    createdAt: { $lte: cutoff },
  };
}

export interface SystemAutoCancelResult {
  id: string;
  orderNumber: string;
  reason: AutoCancelReasonCode;
  alreadyCancelled: boolean;
}

async function systemCancelOrder(
  orderId: string,
  reason: AutoCancelReasonCode,
  claimExtra: Record<string, unknown>,
  now: Date,
): Promise<SystemAutoCancelResult | null> {
  if (!mongoose.isValidObjectId(orderId)) return null;

  const claim = {
    _id: new mongoose.Types.ObjectId(orderId),
    status: { $nin: ['delivered', 'cancelled'] },
    deliveryType: { $ne: 'bulk' },
    isAppReviewDemo: { $ne: true },
    ...claimExtra,
  };

  const note = reason;
  const update = {
    $set: {
      status: 'cancelled',
      cancellationReason: reason,
      cancellationSource: CANCELLATION_SOURCE_SYSTEM,
      cancelledAt: now,
      pickerId: null,
      riderId: null,
      riderStage: 'cancelled',
      offerExpiresAt: null,
    },
    $push: {
      timeline: {
        status: 'cancelled',
        timestamp: now,
        actor: 'system',
        note,
      },
    },
  };

  const claimed = (await Order.findOneAndUpdate(claim, update, { new: false })) as IOrder | null;
  if (!claimed) {
    const current = (await Order.findById(orderId).select('status orderNumber').lean()) as {
      status?: string;
      orderNumber?: string;
    } | null;
    if (current?.status === 'cancelled') {
      return {
        id: orderId,
        orderNumber: String(current.orderNumber || ''),
        reason,
        alreadyCancelled: true,
      };
    }
    return null;
  }

  const heldBy = claimed.pickerId ? String(claimed.pickerId) : null;
  if (heldBy && mongoose.isValidObjectId(heldBy)) {
    await PickerUser.updateOne(
      { _id: new mongoose.Types.ObjectId(heldBy), activeOrderId: String(claimed._id) },
      { $set: { activeOrderId: null } },
    );
  }

  try {
    await settleUndeliveredCancellationRefund(String(claimed._id), reason);
  } catch (err) {
    logger.error('[order-auto-cancel] refund settlement failed', {
      orderId,
      reason,
      error: (err as Error).message,
    });
  }

  const customerNote = customerFacingAutoCancelNote(reason, String(claimed.orderNumber || ''));
  try {
    await onCustomerOrderCancelled(claimed, {
      riderCause: 'expiry',
      customerNote,
      actor: 'system',
    });
  } catch (err) {
    logger.error('[order-auto-cancel] side effects failed', {
      orderId,
      reason,
      error: (err as Error).message,
    });
  }

  emitOrderStatus(orderId, {
    status: 'cancelled',
    riderStage: 'cancelled',
    orderNumber: claimed.orderNumber,
    cause: 'system_auto_cancel',
    cancellationReason: reason,
    cancellationSource: CANCELLATION_SOURCE_SYSTEM,
    cancelledAt: now.toISOString(),
    note: customerNote,
  });

  const { considerTipReversal } = await import('../rider-earnings/tip.service');
  await considerTipReversal(String(claimed._id), 'Order was automatically cancelled before delivery');

  logger.info('[order-auto-cancel] cancelled order', {
    orderId,
    orderNumber: claimed.orderNumber,
    reason,
    createdAt: claimed.createdAt,
  });

  return {
    id: orderId,
    orderNumber: String(claimed.orderNumber || ''),
    reason,
    alreadyCancelled: false,
  };
}

async function cancelBatch(
  filter: Record<string, unknown>,
  reason: AutoCancelReasonCode,
  claimExtra: Record<string, unknown>,
  now: Date,
): Promise<number> {
  const rows = (await Order.find(filter)
    .select('_id')
    .sort({ createdAt: 1 })
    .limit(BATCH_LIMIT)
    .lean()) as Array<{ _id: mongoose.Types.ObjectId }>;

  let cancelled = 0;
  for (const row of rows) {
    const result = await systemCancelOrder(String(row._id), reason, claimExtra, now);
    if (result && !result.alreadyCancelled) cancelled += 1;
  }
  return cancelled;
}

/**
 * Run one sweep: 60m absolute first (superset), then 30m no-engagement.
 * Idempotent — already-cancelled / delivered rows are skipped by the claim.
 */
export async function runOrderAutoCancelSweep(now: Date = new Date()): Promise<{
  maxLifetime: number;
  noEngagement: number;
}> {
  const maxLifetime = await cancelBatch(
    maxLifetimeFilter(now),
    AUTO_CANCEL_MAX_LIFETIME,
    { createdAt: { $lte: new Date(now.getTime() - maxLifetimeCancelMinutes() * 60_000) } },
    now,
  );

  const noEngagement = await cancelBatch(
    noEngagementFilter(now),
    AUTO_CANCEL_NO_ENGAGEMENT,
    {
      createdAt: { $lte: new Date(now.getTime() - noEngagementCancelMinutes() * 60_000) },
      status: { $in: ['pending', 'confirmed'] },
      pickerId: null,
      acceptedAt: null,
      $and: [
        {
          $or: [
            { riderStage: null },
            { riderStage: { $exists: false } },
            { riderStage: { $in: ['offered', 'cancelled'] } },
          ],
        },
        {
          $or: [
            { preparationStage: null },
            { preparationStage: { $exists: false } },
            { preparationStage: '' },
            { preparationStage: 'awaiting_picker' },
          ],
        },
      ],
    },
    now,
  );

  return { maxLifetime, noEngagement };
}

/** Test helper — cancel one order by id if it matches the given reason's claim. */
export async function autoCancelOrderIfDue(
  orderId: string,
  now: Date = new Date(),
): Promise<SystemAutoCancelResult | null> {
  const order = (await Order.findById(orderId)
    .select(
      'createdAt status pickerId riderStage acceptedAt preparationStage deliveryType orderNumber',
    )
    .lean()) as {
    createdAt: Date;
    status?: string;
    pickerId?: unknown;
    riderStage?: string | null;
    acceptedAt?: Date | null;
    preparationStage?: string | null;
    deliveryType?: string;
    orderNumber?: string;
  } | null;
  if (!order) return null;
  if (order.deliveryType === 'bulk') return null;
  if (order.status === 'delivered' || order.status === 'cancelled') {
    return {
      id: orderId,
      orderNumber: String(order.orderNumber || ''),
      reason: AUTO_CANCEL_MAX_LIFETIME,
      alreadyCancelled: order.status === 'cancelled',
    };
  }

  const deadlines = autoCancelDeadlines(order.createdAt, now.getTime());
  if (deadlines.pastMaxLifetime) {
    return systemCancelOrder(
      orderId,
      AUTO_CANCEL_MAX_LIFETIME,
      { createdAt: { $lte: new Date(deadlines.maxLifetimeDeadlineMs) } },
      now,
    );
  }
  if (deadlines.pastNoEngagement && !isOrderEngaged(order)) {
    return systemCancelOrder(
      orderId,
      AUTO_CANCEL_NO_ENGAGEMENT,
      {
        createdAt: { $lte: new Date(deadlines.noEngagementDeadlineMs) },
        status: { $in: ['pending', 'confirmed'] },
        pickerId: null,
        acceptedAt: null,
      },
      now,
    );
  }
  return null;
}
